//! 清掉沒人用的 blob（圖片、GIF、檔案欄位的檔案）。
//!
//! 1. 找出「還有人用」的 blob：從檔案樹走過每個節點（**包括垃圾桶裡的**，還原後圖片還在），
//!    筆記、資料庫、資料庫的每一列，以及 workspace 文件本身。永久刪除的節點、刪掉的資料列，它們的文件還留在儲存層，
//!    但走不到，所以不算。這台裝置存的版本歷史（[`crate::history`]）的正文也算：還原舊版本時圖片要還在。
//! 2. 每份文件掃過所有已知的根（[`TEXT_ROOTS`]、[`MAP_ROOTS`]）裡的所有字串，任何剛好 64 個小寫十六進位字元的片段
//!    都當成 blob ID：`![](blob:<id>)`、`blob:<id>#t=3`、file 欄位的 `{ id }` 都涵蓋，寧可多留也不要誤刪。
//! 3. 沒人用的 blob 先記下「從什麼時候開始沒人用」，連續超過寬限期（[`BLOB_GRACE_MS`]）才真的刪掉。
//!    寬限期讓這些情況不會掉圖片：復原（Ctrl+Z）刪掉的圖片、圖片先上傳了但引用它的修改還沒同步到、
//!    資料列被刪了又被別人的修改救回來。期間又被用到的話，記錄就清掉，重新計算。
//!
//! 桌面版和 Relay 用 [`Workspace::gc_blobs`]（記錄存在 SQLite）；Web 版的 blob 在 IndexedDB，
//! 只跟 Rust 拿 [`Workspace::referenced_blobs`]，記錄和刪除在 JS 端（`packages/host-api` 的 `planBlobGc`，規則相同）。

use std::collections::{BTreeSet, HashSet};

use serde::Serialize;
use yrs::{Any, Array, Doc, GetString, Map, Out, ReadTxn, Transact};

use crate::schema::{read_nodes, NodeKind, NODES, NOTE_BODY, NOTE_PROPS, SKILLS, WORKSPACE_DOC};
use crate::{Result, Workspace};

/// 沒人用的 blob 要連續多久沒人用才刪（30 天）。
pub const BLOB_GRACE_MS: i64 = 30 * 24 * 60 * 60 * 1000;

/// 所有文件可能有的文字根。**新增根的時候要加進來**，否則裡面的 blob 會被當成沒人用。
pub const TEXT_ROOTS: &[&str] = &[NOTE_BODY];
/// 所有文件可能有的 Map 根（workspace：nodes、people、skills（共用的 AI skill，內容是一個 blob）；筆記：props；
/// 資料庫：schema、rows、views；HTML 頁面：site，附帶的檔案）。
pub const MAP_ROOTS: &[&str] = &[NODES, "people", SKILLS, NOTE_PROPS, "schema", "rows", "views", crate::transfer::SITE];

/// 一次清理的結果。
#[derive(Debug, Default, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobGcReport {
    /// 還有人用的 blob 數量。
    pub used: u32,
    /// 沒人用、還在寬限期內的 blob 數量（包括這次剛發現的）。
    pub pending: u32,
    /// 這次刪掉的 blob。
    pub deleted: Vec<String>,
    /// 刪掉的 blob 加起來多大（位元組）。
    pub freed: f64,
}

/// 找出字串裡所有剛好 64 個小寫十六進位字元的片段（前後不能緊接著其他十六進位字元）。
pub fn find_blob_ids(s: &str, out: &mut HashSet<String>) {
    let b = s.as_bytes();
    let hex = |c: u8| c.is_ascii_digit() || (b'a'..=b'f').contains(&c) || (b'A'..=b'F').contains(&c);
    let mut i = 0;
    while i < b.len() {
        if !hex(b[i]) {
            i += 1;
            continue;
        }
        let start = i;
        while i < b.len() && hex(b[i]) {
            i += 1;
        }
        if i - start == 64 {
            let id = &s[start..i];
            if crate::blob::is_valid_blob_id(id) {
                out.insert(id.to_owned());
            }
        }
    }
}

fn walk_any(a: &Any, out: &mut HashSet<String>) {
    match a {
        Any::String(s) => find_blob_ids(s, out),
        Any::Array(items) => items.iter().for_each(|x| walk_any(x, out)),
        Any::Map(m) => m.values().for_each(|x| walk_any(x, out)),
        _ => {}
    }
}

fn walk_out<T: ReadTxn>(txn: &T, v: &Out, out: &mut HashSet<String>) {
    match v {
        Out::Any(a) => walk_any(a, out),
        Out::YText(t) => find_blob_ids(&t.get_string(txn), out),
        Out::YMap(m) => m.iter(txn).for_each(|(_, x)| walk_out(txn, &x, out)),
        Out::YArray(a) => a.iter(txn).for_each(|x| walk_out(txn, &x, out)),
        _ => {}
    }
}

/// 一份文件裡出現的所有 blob ID。
pub fn doc_blob_ids(doc: &Doc, out: &mut HashSet<String>) {
    // get_or_insert_* 需要寫入鎖，要在開讀取 transaction 之前取得
    let texts: Vec<_> = TEXT_ROOTS.iter().map(|r| doc.get_or_insert_text(*r)).collect();
    let maps: Vec<_> = MAP_ROOTS.iter().map(|r| doc.get_or_insert_map(*r)).collect();
    let txn = doc.transact();
    for t in &texts {
        find_blob_ids(&t.get_string(&txn), out);
    }
    for m in &maps {
        m.iter(&txn).for_each(|(_, x)| walk_out(&txn, &x, out));
    }
}

/// 資料庫文件裡所有資料列的 ID（每一列有自己的正文文件）。
fn row_ids(doc: &Doc) -> Vec<String> {
    let rows = doc.get_or_insert_map("rows");
    let txn = doc.transact();
    rows.keys(&txn).map(|k| k.to_string()).collect()
}

impl Workspace {
    /// 還有人用的 blob ID（見模組說明）。
    ///
    /// 還沒有 workspace 文件（檔案樹）時回傳 `None`：例如剛加入 Relay、資料還沒下載完，這時候分不出哪些沒人用。
    pub fn referenced_blobs(&mut self) -> Result<Option<BTreeSet<String>>> {
        let existing: HashSet<String> = self.list_docs()?.into_iter().collect();
        let mut out = HashSet::new();
        if !existing.contains(WORKSPACE_DOC) {
            return Ok(None);
        }
        let nodes = read_nodes(self.doc(WORKSPACE_DOC)?);
        let mut docs = vec![WORKSPACE_DOC.to_string()];
        for n in &nodes {
            match n.kind {
                NodeKind::Folder => {}
                NodeKind::Note | NodeKind::Html => docs.push(n.id.clone()),
                NodeKind::Database => {
                    docs.push(n.id.clone());
                    if existing.contains(&n.id) {
                        docs.extend(row_ids(self.doc(&n.id)?));
                    }
                }
            }
        }
        for id in docs {
            if existing.contains(&id) && crate::workspace::is_valid_doc_id(&id) {
                doc_blob_ids(self.doc(&id)?, &mut out);
            }
        }
        // 舊版本用到的圖片也算有人用（還原之後才不會缺圖）
        for text in self.store().version_texts()? {
            find_blob_ids(&text, &mut out);
        }
        Ok(Some(out.into_iter().collect()))
    }

    /// 標記並清掉沒人用的 blob。`now_ms` 是現在的時間（毫秒），`grace_ms` 通常是 [`BLOB_GRACE_MS`]。
    ///
    /// 還沒有檔案樹時（見 [`Workspace::referenced_blobs`]）什麼都不做。
    pub fn gc_blobs(&mut self, now_ms: i64, grace_ms: i64) -> Result<BlobGcReport> {
        let mut report = BlobGcReport::default();
        let Some(used) = self.referenced_blobs()? else {
            return Ok(report);
        };
        let since: std::collections::HashMap<String, i64> = self.store().blob_orphans()?.into_iter().collect();
        for id in self.list_blobs()? {
            if used.contains(&id) {
                report.used += 1;
                if since.contains_key(&id) {
                    self.store_mut().set_blob_orphan(&id, None)?;
                }
                continue;
            }
            match since.get(&id) {
                None => {
                    self.store_mut().set_blob_orphan(&id, Some(now_ms))?;
                    report.pending += 1;
                }
                Some(&t) if now_ms - t >= grace_ms => {
                    report.freed += self.store_mut().delete_blob(&id)? as f64;
                    report.deleted.push(id);
                }
                Some(_) => report.pending += 1,
            }
        }
        // 記錄裡有、但 blob 已經不在的（例如被別的方式刪掉）
        let present: HashSet<String> = self.list_blobs()?.into_iter().collect();
        for id in since.keys().filter(|id| !present.contains(*id)) {
            self.store_mut().set_blob_orphan(id, None)?;
        }
        if !report.deleted.is_empty() {
            self.store_mut().reclaim()?;
        }
        Ok(report)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::{insert_node, new_doc, NodeInfo};
    use crate::MemoryStore;
    use yrs::{MapPrelim, Text};

    const DAY: i64 = 24 * 60 * 60 * 1000;

    fn id(n: u8) -> String {
        crate::blob::blob_id(&[n])
    }

    fn node(id: &str, kind: NodeKind, trashed: bool) -> NodeInfo {
        NodeInfo { id: id.into(), kind, title: id.into(), parent: String::new(), order: "a".into(), trashed }
    }

    fn tree(ws: &mut Workspace, nodes: &[NodeInfo]) {
        let doc = new_doc();
        let m = doc.get_or_insert_map(NODES);
        let mut txn = doc.transact_mut();
        for n in nodes {
            insert_node(&mut txn, &m, n);
        }
        let u = txn.encode_update_v1();
        drop(txn);
        ws.apply_update(WORKSPACE_DOC, &u).unwrap();
    }

    fn body(ws: &mut Workspace, doc_id: &str, text: &str) {
        let doc = new_doc();
        let t = doc.get_or_insert_text(NOTE_BODY);
        let mut txn = doc.transact_mut();
        t.insert(&mut txn, 0, text);
        let u = txn.encode_update_v1();
        drop(txn);
        ws.apply_update(doc_id, &u).unwrap();
    }

    #[test]
    fn finds_ids_in_text() {
        let a = id(1);
        let mut out = HashSet::new();
        find_blob_ids(&format!("![x](blob:{a}) [[n#t=2]] ![](blob:{a}#t=3)"), &mut out);
        find_blob_ids(&format!("{a}0 x{}", &a[..63]), &mut out); // 65 個、63 個：都不算
        assert_eq!(out, HashSet::from([a]));
    }

    #[test]
    fn referenced_from_notes_rows_files_and_trash() {
        let mut ws = Workspace::open(Box::new(MemoryStore::new()));
        let (img, trashed, file, row_img, gone, deleted_row) = (id(1), id(2), id(3), id(4), id(5), id(6));
        tree(&mut ws, &[node("n1", NodeKind::Note, false), node("n2", NodeKind::Note, true), node("db", NodeKind::Database, false)]);
        body(&mut ws, "n1", &format!("圖 ![](blob:{img})"));
        body(&mut ws, "n2", &format!("垃圾桶 ![](blob:{trashed})"));
        body(&mut ws, "r1", &format!("列 ![](blob:{row_img})"));
        body(&mut ws, "orphan-doc", &format!("永久刪除的筆記 ![](blob:{gone})"));
        body(&mut ws, "r2", &format!("刪掉的列 ![](blob:{deleted_row})"));
        // 資料庫：一列，file 欄位有一個檔案
        let doc = new_doc();
        let rows = doc.get_or_insert_map("rows");
        let mut txn = doc.transact_mut();
        let r = rows.insert(&mut txn, "r1", MapPrelim::default());
        let entry: Any = Any::from(std::collections::HashMap::from([("id".to_string(), Any::from(file.as_str())), ("name".into(), Any::from("a.pdf"))]));
        r.insert(&mut txn, "p_files", Any::Array(vec![entry].into()));
        let u = txn.encode_update_v1();
        drop(txn);
        ws.apply_update("db", &u).unwrap();

        let used = ws.referenced_blobs().unwrap();
        assert_eq!(used, Some(BTreeSet::from([img, trashed, file, row_img])));
    }

    #[test]
    fn html_page_files_are_referenced() {
        // HTML 頁面附帶的檔案（上傳的 zip）：清單在 `site` 這個 Map 裡，不在正文
        let mut ws = Workspace::open(Box::new(MemoryStore::new()));
        let (js, img) = (id(1), id(2));
        tree(&mut ws, &[node("h1", NodeKind::Html, false)]);
        let doc = new_doc();
        let site = doc.get_or_insert_map("site");
        let file = |blob: &str| Any::from(std::collections::HashMap::from([("id".to_string(), Any::from(blob)), ("mime".to_string(), Any::from("x/y"))]));
        let files = Any::from(std::collections::HashMap::from([("js/app.js".to_string(), file(&js)), ("img/a.png".to_string(), file(&img))]));
        let bundle = Any::from(std::collections::HashMap::from([("entry".to_string(), Any::from("index.html")), ("files".to_string(), files)]));
        let mut txn = doc.transact_mut();
        site.insert(&mut txn, "bundle", bundle);
        let u = txn.encode_update_v1();
        drop(txn);
        ws.apply_update("h1", &u).unwrap();
        assert_eq!(ws.referenced_blobs().unwrap(), Some(BTreeSet::from([js, img])));
    }

    #[test]
    fn shared_skills_are_referenced() {
        // 工作區共用的 AI skill：清單在 workspace 文件的 `skills`，內容是一個 blob
        let mut ws = Workspace::open(Box::new(MemoryStore::new()));
        let (skill, gone) = (id(1), id(2));
        tree(&mut ws, &[node("n1", NodeKind::Note, false)]);
        let doc = new_doc();
        let skills = doc.get_or_insert_map("skills");
        let entry = |blob: &str| Any::from(std::collections::HashMap::from([("name".to_string(), Any::from("web")), ("blob".to_string(), Any::from(blob))]));
        let mut txn = doc.transact_mut();
        skills.insert(&mut txn, "web", entry(&skill));
        skills.insert(&mut txn, "old", entry(&gone));
        skills.remove(&mut txn, "old");
        let u = txn.encode_update_v1();
        drop(txn);
        ws.apply_update(WORKSPACE_DOC, &u).unwrap();
        assert_eq!(ws.referenced_blobs().unwrap(), Some(BTreeSet::from([skill])));
    }

    #[test]
    fn gc_waits_for_grace_period() {
        let mut ws = Workspace::open(Box::new(MemoryStore::new()));
        tree(&mut ws, &[node("n1", NodeKind::Note, false)]);
        let used = ws.put_blob(b"used", "image/png").unwrap().id;
        let unused = ws.put_blob(b"unused", "image/png").unwrap().id;
        let revived = ws.put_blob(b"revived", "image/png").unwrap().id;
        body(&mut ws, "n1", &format!("![](blob:{used})"));

        let r = ws.gc_blobs(0, 30 * DAY).unwrap();
        assert_eq!((r.used, r.pending, r.deleted.len()), (1, 2, 0));

        // 中間又被用到：記錄清掉
        body(&mut ws, "n1", &format!("![](blob:{revived})"));
        let r = ws.gc_blobs(10 * DAY, 30 * DAY).unwrap();
        assert_eq!((r.used, r.pending), (2, 1));

        let r = ws.gc_blobs(30 * DAY, 30 * DAY).unwrap();
        assert_eq!(r.deleted, vec![unused.clone()]);
        assert_eq!(r.freed, 6.0);
        assert!(!ws.has_blob(&unused).unwrap());
        assert!(ws.has_blob(&used).unwrap() && ws.has_blob(&revived).unwrap());
        assert!(ws.store().blob_orphans().unwrap().is_empty());
    }

    #[test]
    fn gc_does_nothing_without_the_tree() {
        let mut ws = Workspace::open(Box::new(MemoryStore::new()));
        ws.put_blob(b"x", "image/png").unwrap();
        assert_eq!(ws.referenced_blobs().unwrap(), None);
        let r = ws.gc_blobs(100 * DAY, 0).unwrap();
        assert_eq!(r, BlobGcReport::default());
        assert_eq!(ws.list_blobs().unwrap().len(), 1);
    }

    #[test]
    fn hydrated_docs_count() {
        // Web 版：文件只在記憶體（NullStore），也要算得到
        let mut ws = Workspace::open(Box::new(crate::NullStore));
        let a = id(9);
        let doc = new_doc();
        let m = doc.get_or_insert_map(NODES);
        let mut txn = doc.transact_mut();
        insert_node(&mut txn, &m, &node("n1", NodeKind::Note, false));
        let ws_update = txn.encode_update_v1();
        drop(txn);
        ws.hydrate(WORKSPACE_DOC, &[ws_update]).unwrap();
        let doc = new_doc();
        let t = doc.get_or_insert_text(NOTE_BODY);
        let mut txn = doc.transact_mut();
        t.insert(&mut txn, 0, &format!("![](blob:{a})"));
        let u = txn.encode_update_v1();
        drop(txn);
        ws.hydrate("n1", &[u]).unwrap();
        assert_eq!(ws.referenced_blobs().unwrap(), Some(BTreeSet::from([a])));
    }
}
