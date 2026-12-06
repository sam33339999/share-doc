//! 匯出和匯入整個 workspace。格式跟之後的 GitHub Bridge 相同：
//!
//! ```text
//! <資料夾>/<筆記標題>.md                 正文；筆記的 props 放在 frontmatter
//! <資料夾>/<資料庫標題>/_database.yaml   欄位和檢視（JSON，JSON 本身就是合法的 YAML）
//! <資料夾>/<資料庫標題>/<資料列標題>.md  欄位值放在 frontmatter（以欄位名稱為 key），下面是正文
//! <資料夾>/<頁面標題>.html               HTML 頁面的原始碼（照原樣，不改寫 blob 連結）
//! <資料夾>/<頁面標題>.site/…             附帶檔案的 HTML 頁面（上傳的 zip）：整包照原本的資料夾結構放在這裡，
//!                                        入口的 HTML（正文）也在裡面，所以用瀏覽器直接打開就能看；這種頁面沒有上面那個 .html
//! assets/<blobId>.<副檔名>
//! .share-doc/manifest.json              ID 和順序（以及人員清單、標籤），讓重新匯入時可以完整還原
//! .share-doc/comments/<頁面 ID>.json     那一頁的留言（只有有留言的頁面才有）
//! ```
//!
//! 資料列的 frontmatter：select / multi_select 寫選項名稱，relation 寫 `[[列標題]]`，
//! person 寫人員名稱，file 寫 `{ "name", "path", "mime" }`（path 是相對於那個 .md 的 assets 路徑）。
//!
//! manifest 的版本：1 = 最初的格式；2 = 加上 `people`、person 和 file 欄位（v0.7.0）；
//! 3 = 加上 HTML 頁面（`kind: "html"`，v0.28.0）；4 = 加上留言（`.share-doc/comments/`，v0.44.0）；
//! 5 = 加上標籤（manifest 的 `labels` 清單、每個節點的 `labels`：標籤 ID → `user` / `auto`）；
//! 6 = 加上 HTML 頁面附帶的檔案（節點的 `site`：`dir`、`entry`、`files`：路徑 → MIME；頁面 Doc 的結構見 `packages/model/src/site.ts`）。
//! 都能匯入；舊版匯入 3 時會略過 HTML 頁面，匯入 4 時會略過留言，匯入 5 時會略過標籤，匯入 6 時附帶檔案的 HTML 頁面會是空的。
//!
//! 留言檔：`{ "version": 1, "page": 匯出路徑, "threads": [{ id, quote, from, to, created, resolved, messages }] }`。
//! `from` / `to` 是留言範圍在正文裡的位置（UTF-16，跟 JS 的字串索引一樣），原文被整段刪掉時是 null；
//! 匯入時從位置重新產生 `Y.RelativePosition`（舊的指向原本文件裡的項目，換了文件就失效）。
//!
//! 沒有 manifest 的資料夾（例如 Obsidian vault）也能匯入：資料夾變成資料夾，.md 變成筆記，.html 變成 HTML 頁面，圖片變成 blob；
//! Obsidian 的語法轉成我們的（見 `obsidian.rs`）。Notion 的匯出先由 `notion.rs` 轉成這個格式再匯入。
//! 垃圾桶裡的項目不會匯出。

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value as J};
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{Any, Array, ArrayPrelim, Assoc, Doc, IndexedSequence, Map, MapPrelim, MapRef, Out, ReadTxn, StickyIndex, Text, Transact};

use crate::blob::{blob_id, is_valid_blob_id};
use crate::db::model::{any_to_json, file_entries, read_database, read_people, PropKind};
use crate::labels::{insert_label, read_labels, read_node_labels, set_node_labels, LabelDef, LABELS};
use crate::schema::{encode_state, insert_node, new_doc, note_body, read_nodes, NodeInfo, NodeKind, NODES, NOTE_BODY, NOTE_PROPS, WORKSPACE_DOC};
use crate::{Error, Result, Workspace};

pub const MANIFEST_PATH: &str = ".share-doc/manifest.json";
/// 匯出格式的版本（見檔案開頭的說明）。
pub const MANIFEST_VERSION: u32 = 6;
/// 每一頁的留言（見檔案開頭的說明）。
pub const COMMENTS_DIR: &str = ".share-doc/comments";
/// 頁面 Doc 裡放留言的 Y.Map（跟 `packages/model/src/comments.ts` 一樣）。
const COMMENTS: &str = "comments";
/// HTML 頁面 Doc 裡放附帶檔案的 Y.Map 和它的 key（跟 `packages/model/src/site.ts` 一樣）。
pub const SITE: &str = "site";
const SITE_BUNDLE: &str = "bundle";

#[derive(Debug, Clone)]
pub struct ExportFile {
    pub path: String,
    pub data: Vec<u8>,
}

#[derive(Debug, Default)]
pub struct ExportBundle {
    pub files: Vec<ExportFile>,
    /// 要另外寫入的 blob：(blobId, 路徑)。由 Host 從自己的 blob 儲存讀出內容。
    pub assets: Vec<(String, String)>,
}

#[derive(Debug, Serialize, Deserialize, Default)]
struct Manifest {
    version: u32,
    nodes: Vec<ManifestNode>,
    /// 整個 workspace 的人員清單（person 欄位用；匯入時保留 ID 和顏色）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    people: Vec<ManifestPerson>,
    /// 標籤清單（第 5 版）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    labels: Vec<LabelDef>,
}

#[derive(Debug, Serialize, Deserialize)]
struct ManifestPerson {
    id: String,
    name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    color: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct ManifestNode {
    id: String,
    kind: String,
    path: String,
    parent: String,
    order: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    rows: Vec<ManifestRow>,
    /// 貼著的標籤：標籤 ID → `user` / `auto`（第 5 版）。
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    labels: BTreeMap<String, String>,
    /// HTML 頁面附帶的檔案（第 6 版）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    site: Option<ManifestSite>,
}

#[derive(Debug, Serialize, Deserialize)]
struct ManifestSite {
    /// 整包放在哪個資料夾（匯出路徑）。
    dir: String,
    /// 入口的 HTML 在這包裡的路徑（內容是頁面的正文）。
    entry: String,
    /// 其他檔案：這包裡的路徑 → MIME。
    files: BTreeMap<String, String>,
}

/// 這包裡的路徑：不能跑到外面（`..`）、不能是絕對路徑。
fn site_path_ok(p: &str) -> bool {
    !p.is_empty() && !p.starts_with('/') && !p.contains('\\') && p.split('/').all(|s| !s.is_empty() && s != "." && s != "..")
}

/// HTML 頁面附帶的檔案：(入口, [(路徑, blob ID, MIME)])。沒有、或格式不對回傳 None。
pub fn read_site(doc: &Doc) -> Option<(String, Vec<(String, String, String)>)> {
    let m = doc.get_or_insert_map(SITE);
    let txn = doc.transact();
    let Some(Out::Any(a)) = m.get(&txn, SITE_BUNDLE) else { return None };
    let j = any_to_json(&a);
    let entry = j["entry"].as_str().filter(|e| site_path_ok(e))?.to_string();
    let mut files = vec![];
    for (path, f) in j["files"].as_object()? {
        let (Some(id), Some(mime)) = (f["id"].as_str(), f["mime"].as_str()) else { continue };
        if site_path_ok(path) && *path != entry && is_valid_blob_id(id) {
            files.push((path.clone(), id.to_string(), mime.to_string()));
        }
    }
    files.sort();
    Some((entry, files))
}

fn write_site(doc: &Doc, entry: &str, files: &[(String, String, String, usize)]) {
    let m = doc.get_or_insert_map(SITE);
    let files: HashMap<String, Any> = files
        .iter()
        .map(|(path, id, mime, size)| {
            let f = HashMap::from([("id".to_string(), Any::from(id.as_str())), ("mime".to_string(), Any::from(mime.as_str())), ("size".to_string(), Any::from(*size as f64))]);
            (path.clone(), Any::from(f))
        })
        .collect();
    let bundle = HashMap::from([("entry".to_string(), Any::from(entry)), ("files".to_string(), Any::from(files))]);
    m.insert(&mut doc.transact_mut(), SITE_BUNDLE, Any::from(bundle));
}

#[derive(Debug, Serialize, Deserialize)]
struct ManifestRow {
    id: String,
    path: String,
    order: String,
}

pub fn ext_for_mime(mime: &str) -> &'static str {
    match mime {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/svg+xml" => "svg",
        "image/avif" => "avif",
        "application/pdf" => "pdf",
        _ => "bin",
    }
}

pub fn mime_for_path(path: &str) -> Option<&'static str> {
    let ext = path.rsplit('.').next()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        "pdf" => "application/pdf",
        _ => return None,
    })
}

/// 檔名不能用的字元換成全形或底線；保留中文。
pub fn sanitize(name: &str) -> String {
    let s: String = name
        .trim()
        .chars()
        .map(|c| match c {
            '/' => '／',
            '\\' => '＼',
            ':' => '：',
            '*' => '＊',
            '?' => '？',
            '"' => '＂',
            '<' => '＜',
            '>' => '＞',
            '|' => '｜',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let s = s.trim_start_matches('.').to_string();
    if s.is_empty() { "未命名".into() } else { s.chars().take(120).collect() }
}

fn unique(used: &mut HashSet<String>, dir: &str, base: &str, ext: &str) -> String {
    let mut n = 1;
    loop {
        let name = if n == 1 { format!("{base}{ext}") } else { format!("{base} ({n}){ext}") };
        let path = if dir.is_empty() { name } else { format!("{dir}/{name}") };
        if used.insert(path.to_lowercase()) {
            return path;
        }
        n += 1;
    }
}

pub(crate) fn frontmatter(fields: &[(String, J)]) -> String {
    if fields.is_empty() {
        return String::new();
    }
    let mut s = String::from("---\n");
    for (k, v) in fields {
        s.push_str(&format!("{}: {}\n", J::String(k.clone()), v));
    }
    s.push_str("---\n\n");
    s
}

/// 拆出 frontmatter：回傳 (欄位, 正文)。我們自己輸出的是「一行一個 key、值是 JSON」；
/// 另外也認得 Obsidian 常見的 YAML：`key: [a, b]`、下一行開始的 `- 項目` 清單、`|` / `>` 多行文字。巢狀的物件略過。
pub fn parse_frontmatter(text: &str) -> (Vec<(String, J)>, String) {
    let t = text.strip_prefix('\u{feff}').unwrap_or(text);
    let Some(rest) = t.strip_prefix("---\n").or_else(|| t.strip_prefix("---\r\n")) else {
        return (vec![], t.to_string());
    };
    let Some(end) = rest.find("\n---") else { return (vec![], t.to_string()) };
    let head = &rest[..end];
    let mut body = &rest[end + 4..];
    body = body.strip_prefix('\r').unwrap_or(body);
    body = body.strip_prefix('\n').unwrap_or(body);
    body = body.strip_prefix('\n').unwrap_or(body);
    let lines: Vec<&str> = head.lines().map(str::trim_end).collect();
    let indented = |l: &str| l.starts_with(' ') || l.starts_with('\t');
    let mut out = vec![];
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        i += 1;
        if line.trim().is_empty() || line.trim_start().starts_with('#') || indented(line) || line.starts_with('-') {
            continue;
        }
        let (k, v) = if line.starts_with('"') {
            match serde_json::Deserializer::from_str(line).into_iter::<String>().next() {
                Some(Ok(k)) => {
                    let after = &line[serde_json::to_string(&k).unwrap().len()..];
                    (k, after.trim_start().strip_prefix(':').unwrap_or("").trim())
                }
                _ => continue,
            }
        } else {
            match line.split_once(':') {
                Some((k, v)) => (k.trim().to_string(), v.trim()),
                None => continue,
            }
        };
        let val = if v.is_empty() {
            // 下面幾行的 `- 項目`（YAML 清單；可以縮排也可以不縮排）
            let mut items = vec![];
            while i < lines.len() {
                let l = lines[i];
                let t = l.trim();
                if let Some(item) = t.strip_prefix("- ").or((t == "-").then_some("")) {
                    if !item.trim().is_empty() {
                        items.push(yaml_scalar(item.trim()));
                    }
                } else if !(t.is_empty() || indented(l)) {
                    break;
                }
                i += 1;
            }
            if items.is_empty() { J::Null } else { J::Array(items) }
        } else if matches!(v, "|" | "|-" | "|+" | ">" | ">-" | ">+") {
            let mut parts = vec![];
            while i < lines.len() && (lines[i].trim().is_empty() || indented(lines[i])) {
                parts.push(lines[i].trim());
                i += 1;
            }
            let joined = parts.join(if v.starts_with('|') { "\n" } else { " " });
            J::String(joined.trim_end().to_string())
        } else {
            yaml_scalar(v)
        };
        out.push((k, val));
    }
    (out, body.to_string())
}

/// 一個 YAML 值：先當成 JSON（我們自己輸出的），不行再當成 `[a, b]`、`'單引號'` 或一般文字。
fn yaml_scalar(v: &str) -> J {
    if let Ok(j) = serde_json::from_str::<J>(v) {
        return j;
    }
    if let Some(inner) = v.strip_prefix('[').and_then(|r| r.strip_suffix(']')) {
        return J::Array(inner.split(',').map(str::trim).filter(|x| !x.is_empty()).map(yaml_scalar).collect());
    }
    if v == "~" {
        return J::Null;
    }
    if let Some(inner) = v.strip_prefix('\'').and_then(|r| r.strip_suffix('\'')) {
        return J::String(inner.replace("''", "'"));
    }
    J::String(v.trim_matches('"').to_string())
}

fn rewrite_blob_links(body: &str, depth: usize, ext_of: &dyn Fn(&str) -> Option<String>, used: &mut BTreeMap<String, String>) -> String {
    let prefix = "../".repeat(depth);
    let mut out = String::with_capacity(body.len());
    let mut rest = body;
    while let Some(i) = rest.find("](blob:") {
        out.push_str(&rest[..i + 2]);
        let after = &rest[i + 7..];
        let id: String = after.chars().take(64).collect();
        if is_valid_blob_id(&id) && after[64..].starts_with(')') {
            let path = asset_path(&id, None, ext_of, used);
            out.push_str(&format!("{prefix}{path}"));
            rest = &after[64..];
        } else {
            out.push_str("blob:");
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

/// blob 匯出後的路徑（`assets/<id>.<副檔名>`）。同一個 blob 只會有一個路徑：已經決定過的就沿用。
/// 副檔名依 MIME；認不得的 MIME 用原本的檔名的副檔名（file 欄位），再不行就是 bin。
fn asset_path(id: &str, file_name: Option<&str>, ext_of: &dyn Fn(&str) -> Option<String>, used: &mut BTreeMap<String, String>) -> String {
    if let Some(p) = used.get(id) {
        return p.clone();
    }
    let from_name = file_name
        .and_then(|n| n.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()))
        .filter(|e| !e.is_empty() && e.len() <= 8 && e.chars().all(|c| c.is_ascii_alphanumeric()));
    let ext = ext_of(id).filter(|e| e != "bin").or(from_name).unwrap_or_else(|| "bin".into());
    let path = format!("assets/{id}.{ext}");
    used.insert(id.to_string(), path.clone());
    path
}

fn note_props_json<T: ReadTxn>(txn: &T, m: &MapRef) -> Vec<(String, J)> {
    let mut v: Vec<(String, J)> = m
        .iter(txn)
        .filter_map(|(k, v)| match v {
            Out::Any(a) => Some((k.to_string(), any_to_json(&a))),
            _ => None,
        })
        .collect();
    v.sort_by(|a, b| a.0.cmp(&b.0));
    v
}

/// 匯出。`mime_of` 用來決定 asset 的副檔名。
pub fn export_workspace(ws: &mut Workspace, mime_of: &dyn Fn(&str) -> Option<String>) -> Result<ExportBundle> {
    let nodes = read_nodes(ws.doc(WORKSPACE_DOC)?);
    let by_id: HashMap<&str, &NodeInfo> = nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    let trashed = |id: &str| {
        let mut cur = by_id.get(id).copied();
        let mut guard = 0;
        while let Some(n) = cur {
            if n.trashed || guard > 1000 {
                return true;
            }
            guard += 1;
            cur = by_id.get(n.parent.as_str()).copied();
        }
        false
    };
    let ext_of = |id: &str| mime_of(id).map(|m| ext_for_mime(&m).to_string());

    // 依父節點分組並排序，從根目錄往下產生路徑
    let mut children: BTreeMap<String, Vec<&NodeInfo>> = BTreeMap::new();
    for n in nodes.iter().filter(|n| !trashed(&n.id)) {
        let p = if by_id.contains_key(n.parent.as_str()) { n.parent.clone() } else { String::new() };
        children.entry(p).or_default().push(n);
    }
    for v in children.values_mut() {
        v.sort_by(|a, b| a.order.cmp(&b.order).then_with(|| a.id.cmp(&b.id)));
    }
    let mut used = HashSet::from(["assets".to_string(), ".share-doc".to_string()]);
    let mut paths: HashMap<String, String> = HashMap::new();
    let mut stack: Vec<(String, String)> = vec![(String::new(), String::new())];
    let mut order: Vec<&NodeInfo> = vec![];
    while let Some((pid, dir)) = stack.pop() {
        for n in children.get(&pid).cloned().unwrap_or_default() {
            let base = sanitize(&n.title);
            let path = match n.kind {
                NodeKind::Note => unique(&mut used, &dir, &base, ".md"),
                NodeKind::Html => unique(&mut used, &dir, &base, ".html"),
                _ => unique(&mut used, &dir, &base, ""),
            };
            paths.insert(n.id.clone(), path.clone());
            order.push(n);
            if n.kind == NodeKind::Folder {
                stack.push((n.id.clone(), path));
            }
        }
    }

    let mut bundle = ExportBundle::default();
    let mut assets: BTreeMap<String, String> = BTreeMap::new();
    // HTML 頁面附帶的檔案：同一個 blob 可以出現在好幾個路徑（各頁各放一份），所以不跟 assets/ 那些共用同一張表
    let mut site_assets: Vec<(String, String)> = vec![];
    let people = read_people(ws.doc(WORKSPACE_DOC)?);
    let mut node_labels = read_node_labels(ws.doc(WORKSPACE_DOC)?);
    let mut manifest = Manifest {
        version: MANIFEST_VERSION,
        nodes: vec![],
        people: people.iter().map(|p| ManifestPerson { id: p.id.clone(), name: p.name.clone(), color: p.color.clone() }).collect(),
        labels: read_labels(ws.doc(WORKSPACE_DOC)?),
    };

    for n in order {
        let path = paths[&n.id].clone();
        let depth = path.matches('/').count();
        let mut mnode = ManifestNode {
            id: n.id.clone(),
            kind: n.kind.as_str().into(),
            path: path.clone(),
            parent: n.parent.clone(),
            order: n.order.clone(),
            rows: vec![],
            labels: node_labels.remove(&n.id).unwrap_or_default(),
            site: None,
        };
        match n.kind {
            NodeKind::Folder => {}
            NodeKind::Note => {
                let doc = ws.doc(&n.id)?;
                let props = {
                    let m = doc.get_or_insert_map(NOTE_PROPS);
                    note_props_json(&doc.transact(), &m)
                };
                let body = rewrite_blob_links(&note_body(doc), depth, &ext_of, &mut assets);
                push_comments(&mut bundle, &n.id, &path, doc);
                bundle.files.push(ExportFile { path, data: format!("{}{}", frontmatter(&props), body).into_bytes() });
            }
            NodeKind::Html => {
                let doc = ws.doc(&n.id)?;
                let body = note_body(doc).into_bytes();
                match read_site(doc) {
                    None => bundle.files.push(ExportFile { path, data: body }),
                    Some((entry, files)) => {
                        // 整包放在 `<標題>.site/`，入口（正文）也放進去：資料夾裡的相對路徑才接得起來
                        let dir = format!("{}.site", path.strip_suffix(".html").unwrap_or(&path));
                        bundle.files.push(ExportFile { path: format!("{dir}/{entry}"), data: body });
                        let mut listed = BTreeMap::new();
                        for (p, id, mime) in files {
                            site_assets.push((id, format!("{dir}/{p}")));
                            listed.insert(p, mime);
                        }
                        mnode.site = Some(ManifestSite { dir, entry, files: listed });
                    }
                }
            }
            NodeKind::Database => {
                let snap = crate::db::snapshot(ws, &n.id)?;
                let schema = database_json(ws.doc(&n.id)?);
                bundle.files.push(ExportFile { path: format!("{path}/_database.yaml"), data: serde_json::to_vec_pretty(&schema).unwrap() });
                let titles = |db: &str, ws: &mut Workspace| -> Result<HashMap<String, String>> {
                    let s = read_database(db, ws.doc(db)?);
                    Ok(s.rows.iter().map(|r| (r.id.clone(), s.row_title(r))).collect())
                };
                let mut target_titles: HashMap<String, HashMap<String, String>> = HashMap::new();
                for p in snap.props.iter().filter(|p| p.kind == PropKind::Relation) {
                    if let Some(t) = &p.target {
                        if crate::workspace::is_valid_doc_id(t) && !target_titles.contains_key(t) {
                            target_titles.insert(t.clone(), titles(t, ws)?);
                        }
                    }
                }
                let mut row_used = HashSet::from(["_database.yaml".to_string()]);
                for r in &snap.rows {
                    let rpath = unique(&mut row_used, "", &sanitize(&snap.row_title(r)), ".md");
                    let mut fm = vec![];
                    for p in &snap.props {
                        let raw = r.values.get(&p.id);
                        let v = match (p.kind, raw) {
                            (PropKind::Title | PropKind::Rollup | PropKind::Formula, _) | (_, None) => continue,
                            (PropKind::Select, Some(J::String(id))) => p.option(id).map(|o| J::String(o.name.clone())).unwrap_or(J::Null),
                            (PropKind::MultiSelect | PropKind::Person, Some(J::Array(a))) => J::Array(
                                a.iter().filter_map(|v| v.as_str()).filter_map(|id| p.option(id)).map(|o| J::String(o.name.clone())).collect(),
                            ),
                            (PropKind::File | PropKind::Image, raw @ Some(_)) => {
                                let prefix = "../".repeat(depth + 1);
                                J::Array(
                                    file_entries(raw)
                                        .into_iter()
                                        .map(|f| {
                                            let path = asset_path(&f.id, Some(&f.name), &ext_of, &mut assets);
                                            json!({ "name": f.name, "path": format!("{prefix}{path}"), "mime": f.mime })
                                        })
                                        .collect(),
                                )
                            }
                            (PropKind::Relation, Some(J::Array(a))) => {
                                // 跟查詢端一樣：去掉重複和不存在的列，「只能連一筆」只匯出第一筆
                                let t = p.target.as_ref().and_then(|t| target_titles.get(t));
                                let mut seen = HashSet::new();
                                J::Array(
                                    a.iter()
                                        .filter_map(|v| v.as_str())
                                        .filter(|id| seen.insert(*id))
                                        .filter_map(|id| t.and_then(|t| t.get(id)))
                                        .take(p.limit.map_or(usize::MAX, |n| n as usize))
                                        .map(|title| J::String(format!("[[{title}]]")))
                                        .collect(),
                                )
                            }
                            (_, Some(v)) => v.clone(),
                        };
                        if !v.is_null() {
                            fm.push((p.name.clone(), v));
                        }
                    }
                    let row_doc = ws.doc(&r.id)?;
                    let body = rewrite_blob_links(&note_body(row_doc), depth + 1, &ext_of, &mut assets);
                    push_comments(&mut bundle, &r.id, &format!("{path}/{rpath}"), row_doc);
                    bundle.files.push(ExportFile { path: format!("{path}/{rpath}"), data: format!("{}{}", frontmatter(&fm), body).into_bytes() });
                    mnode.rows.push(ManifestRow { id: r.id.clone(), path: rpath, order: r.order.clone() });
                }
            }
        }
        manifest.nodes.push(mnode);
    }
    bundle.files.push(ExportFile { path: MANIFEST_PATH.into(), data: serde_json::to_vec_pretty(&manifest).unwrap() });
    bundle.assets = assets.into_iter().collect();
    bundle.assets.extend(site_assets);
    Ok(bundle)
}

/// 數字是整數時寫成整數（時間戳記不要變成 `1733200000000.0`）。
fn tidy_numbers(v: J) -> J {
    match v {
        J::Number(n) => match n.as_f64() {
            Some(f) if f.fract() == 0.0 && f.abs() < 9.0e15 => J::from(f as i64),
            _ => J::Number(n),
        },
        J::Array(a) => J::Array(a.into_iter().map(tidy_numbers).collect()),
        J::Object(o) => J::Object(o.into_iter().map(|(k, v)| (k, tidy_numbers(v))).collect()),
        v => v,
    }
}

/// 一頁的留言（討論串依位置、建立時間排；原文被刪掉的放最後）。
pub fn read_comments(doc: &Doc) -> Vec<J> {
    // get_or_insert_map 要在開讀取 transaction 之前（見 database_json）
    let map = doc.get_or_insert_map(COMMENTS);
    let txn = doc.transact();
    let pos = |v: Option<Out>| -> Option<u32> {
        match v {
            Some(Out::Any(Any::Buffer(b))) => StickyIndex::decode_v1(&b).ok()?.get_offset(&txn).map(|o| o.index),
            _ => None,
        }
    };
    let mut out: Vec<(Option<u32>, f64, String, J)> = vec![];
    for (id, v) in map.iter(&txn) {
        let Out::YMap(t) = v else { continue };
        let quote = match t.get(&txn, "quote") {
            Some(Out::Any(Any::String(s))) => s.to_string(),
            _ => String::new(),
        };
        let (from, to) = (pos(t.get(&txn, "start")), pos(t.get(&txn, "end")));
        // 跟 comments.ts 的 readThread 一樣：開頭追上結尾（本來就是空範圍的不算）= 原文被整段刪掉
        let range = match (from, to) {
            (Some(f), Some(e)) if !(e <= f && !quote.is_empty()) => Some((f, e.max(f))),
            _ => None,
        };
        let any = |k: &str| match t.get(&txn, k) {
            Some(Out::Any(a)) => any_to_json(&a),
            _ => J::Null,
        };
        let created = any("created").as_f64().unwrap_or(0.0);
        let messages: Vec<J> = match t.get(&txn, "messages") {
            Some(Out::YArray(a)) => a
                .iter(&txn)
                .filter_map(|m| match m {
                    Out::Any(a) => Some(any_to_json(&a)),
                    _ => None,
                })
                .collect(),
            _ => vec![],
        };
        let thread = json!({
            "id": id,
            "quote": quote,
            "from": range.map(|r| r.0),
            "to": range.map(|r| r.1),
            "created": created,
            "resolved": any("resolved"),
            "messages": messages,
        });
        out.push((range.map(|r| r.0), created, id.to_string(), tidy_numbers(thread)));
    }
    out.sort_by(|a, b| {
        let p = |x: Option<u32>| x.map_or(u64::MAX, u64::from);
        p(a.0).cmp(&p(b.0)).then(a.1.total_cmp(&b.1)).then_with(|| a.2.cmp(&b.2))
    });
    out.into_iter().map(|x| x.3).collect()
}

fn push_comments(bundle: &mut ExportBundle, id: &str, page: &str, doc: &Doc) {
    let threads = read_comments(doc);
    if threads.is_empty() {
        return;
    }
    let data = serde_json::to_vec_pretty(&json!({ "version": 1, "page": page, "threads": threads })).unwrap();
    bundle.files.push(ExportFile { path: format!("{COMMENTS_DIR}/{id}.json"), data });
}

/// 把留言寫回頁面 Doc（正文要先寫好）：從 `from` / `to` 重新產生相對位置。
/// 開頭往右黏、結尾往左黏（跟 comments.ts 的 anchor 一樣）；位置是 null 的（原文已刪除）兩端都放在開頭。
fn write_comments(doc: &Doc, threads: &[J]) {
    let text = doc.get_or_insert_text(NOTE_BODY);
    let map = doc.get_or_insert_map(COMMENTS);
    let mut txn = doc.transact_mut();
    let len = text.len(&txn);
    let sticky = |txn: &yrs::TransactionMut, i: u32, assoc: Assoc| -> Any {
        let idx = text.sticky_index(txn, i, assoc).unwrap_or_else(|| StickyIndex::from_type(txn, &text, assoc));
        Any::Buffer(idx.encode_v1().into())
    };
    for t in threads {
        let Some(id) = t["id"].as_str().filter(|s| !s.is_empty() && s.len() <= 128) else { continue };
        let (start, end) = match (t["from"].as_u64(), t["to"].as_u64()) {
            (Some(f), Some(e)) => {
                let f = (f.min(u64::from(len))) as u32;
                let e = (e.min(u64::from(len)) as u32).max(f);
                (sticky(&txn, f, Assoc::After), sticky(&txn, e, Assoc::Before))
            }
            _ => (sticky(&txn, 0, Assoc::Before), sticky(&txn, 0, Assoc::Before)),
        };
        let messages: Vec<Any> = t["messages"].as_array().map(|a| a.iter().filter(|m| m.is_object()).map(json_to_any).collect()).unwrap_or_default();
        if messages.is_empty() {
            continue;
        }
        let m = map.insert(&mut txn, id, MapPrelim::default());
        m.insert(&mut txn, "quote", t["quote"].as_str().unwrap_or(""));
        m.insert(&mut txn, "start", start);
        m.insert(&mut txn, "end", end);
        m.insert(&mut txn, "created", t["created"].as_f64().unwrap_or(0.0));
        m.insert(&mut txn, "resolved", if t["resolved"].is_object() { json_to_any(&t["resolved"]) } else { Any::Null });
        m.insert(&mut txn, "messages", ArrayPrelim::from(messages));
    }
}

/// 桌面版：asset 的 MIME 直接從儲存層查。
pub fn export_workspace_with_store(ws: &mut Workspace) -> Result<ExportBundle> {
    // 先收集所有 blob 的 MIME（只在需要時查，避免借用衝突）
    let mut mimes: HashMap<String, String> = HashMap::new();
    let probe = export_workspace(ws, &|_| None)?;
    for (id, _) in &probe.assets {
        if let Some((m, _)) = ws.get_blob(id)? {
            mimes.insert(id.clone(), m);
        }
    }
    export_workspace(ws, &|id| mimes.get(id).cloned())
}

/// Database Doc 的欄位和檢視（原始 JSON，保留 ID，給 _database.yaml 用）。
fn database_json(doc: &Doc) -> J {
    // 注意：get_or_insert_map 需要寫入鎖，一定要在開讀取 transaction 之前取得，否則會死鎖。
    let schema = doc.get_or_insert_map("schema");
    let views = doc.get_or_insert_map("views");
    let txn = doc.transact();
    let dump = |root: &MapRef| -> J {
        let mut entries: Vec<(String, J)> = root
            .iter(&txn)
            .filter_map(|(k, v)| match v {
                Out::YMap(m) => {
                    let obj: serde_json::Map<String, J> = m
                        .iter(&txn)
                        .filter_map(|(k, v)| match v {
                            Out::Any(a) => Some((k.to_string(), any_to_json(&a))),
                            _ => None,
                        })
                        .collect();
                    Some((k.to_string(), J::Object(obj)))
                }
                _ => None,
            })
            .collect();
        entries.sort_by(|a, b| {
            let oa = a.1.get("order").and_then(|o| o.as_str()).unwrap_or("");
            let ob = b.1.get("order").and_then(|o| o.as_str()).unwrap_or("");
            oa.cmp(ob).then_with(|| a.0.cmp(&b.0))
        });
        J::Array(entries.into_iter().map(|(id, mut v)| {
            v.as_object_mut().unwrap().insert("id".into(), J::String(id));
            v
        }).collect())
    };
    json!({ "version": 1, "props": dump(&schema), "views": dump(&views) })
}

// ── 匯入 ──

#[derive(Debug, Default)]
pub struct ImportPlan {
    /// (文件 ID, 完整狀態的 update)
    pub docs: Vec<(String, Vec<u8>)>,
    /// (mime, 內容)
    pub blobs: Vec<(String, Vec<u8>)>,
    pub notes: u32,
    pub databases: u32,
    pub rows: u32,
    pub warnings: Vec<String>,
}

fn json_to_any(v: &J) -> Any {
    match v {
        J::Null => Any::Null,
        J::Bool(b) => Any::Bool(*b),
        J::Number(n) => Any::from(n.as_f64().unwrap_or(0.0)),
        J::String(s) => Any::from(s.clone()),
        J::Array(a) => Any::from(a.iter().map(json_to_any).collect::<Vec<_>>()),
        J::Object(o) => Any::from(o.iter().map(|(k, v)| (k.clone(), json_to_any(v))).collect::<HashMap<_, _>>()),
    }
}

pub(crate) fn new_id() -> String {
    // 匯入時產生新 ID：UUID v4 格式（由 fastrand 提供亂數，wasm 也能用）
    let mut b = [0u8; 16];
    for x in b.iter_mut() {
        *x = fastrand::u8(..);
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = hex::encode(b);
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

pub(crate) fn order_keys(n: usize) -> Vec<String> {
    // 簡單的遞增排序鍵（fractional-indexing 相容：a0, a1, …, a9, aA…）
    const DIGITS: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    (0..n)
        .map(|i| {
            if i < 62 {
                format!("a{}", DIGITS[i] as char)
            } else {
                let (hi, lo) = (i / 62, i % 62);
                format!("b{}{}", DIGITS[hi.min(61)] as char, DIGITS[lo] as char)
            }
        })
        .collect()
}

fn body_doc(text: &str, comments: &[J]) -> Vec<u8> {
    let d = new_doc();
    d.get_or_insert_text(NOTE_BODY).insert(&mut d.transact_mut(), 0, text);
    if !comments.is_empty() {
        write_comments(&d, comments);
    }
    encode_state(&d)
}

pub(crate) fn dir_of(path: &str) -> &str {
    path.rfind('/').map(|i| &path[..i]).unwrap_or("")
}

pub(crate) fn join(dir: &str, rel: &str) -> String {
    let mut parts: Vec<&str> = if dir.is_empty() { vec![] } else { dir.split('/').collect() };
    for seg in rel.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    parts.join("/")
}

/// 解開網址的 %XX（UTF-8）；不合法的照原樣留下。
pub(crate) fn pct_decode(s: &str) -> String {
    if !s.contains('%') {
        return s.to_string();
    }
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
        if b[i] == b'%' && i + 2 < b.len() {
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| s.to_string())
}

/// 把正文裡指向檔案的連結 `](相對路徑)` 換成 `](blob:<id>)`。
fn link_blobs(body: &str, dir: &str, blob_of_path: &HashMap<String, String>) -> String {
    let mut out = String::with_capacity(body.len());
    let mut rest = body;
    while let Some(i) = rest.find("](") {
        out.push_str(&rest[..i + 2]);
        let after = &rest[i + 2..];
        match after.find(')') {
            Some(j) => {
                let target = &after[..j];
                let decoded = pct_decode(target);
                match blob_of_path.get(&join(dir, &decoded)) {
                    Some(id) => out.push_str(&format!("blob:{id}")),
                    None => out.push_str(target),
                }
                out.push(')');
                rest = &after[j + 1..];
            }
            None => {
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// 依檔案建立匯入計畫（不修改任何 workspace；由 Host 把 docs 和 blobs 寫進新的 workspace）。
pub fn plan_import(files: &[(String, Vec<u8>)]) -> Result<ImportPlan> {
    let normalized: Vec<(String, &[u8])> = files
        .iter()
        .map(|(p, d)| (p.replace('\\', "/").trim_start_matches("./").to_string(), d.as_slice()))
        .filter(|(p, _)| !p.split('/').any(|s| s == ".." ) && !p.starts_with('/'))
        .collect();
    let mut plan = ImportPlan::default();

    // Notion 的匯出先轉成我們的格式
    let has_manifest = normalized.iter().any(|(p, _)| p == MANIFEST_PATH);
    let notion = !has_manifest && crate::notion::is_notion(&normalized.iter().map(|(p, _)| p.as_str()).collect::<Vec<_>>());
    let converted = if notion { crate::notion::convert(&normalized, &mut plan.warnings) } else { vec![] };
    let files: Vec<(String, &[u8])> = if notion { converted.iter().map(|(p, d)| (p.clone(), d.as_slice())).collect() } else { normalized };

    // 1. Blob：所有可以辨識的媒體檔
    let mut blob_of_path: HashMap<String, String> = HashMap::new();
    for (p, d) in &files {
        if let Some(mime) = mime_for_path(p) {
            let id = blob_id(d);
            blob_of_path.insert(p.clone(), id);
            plan.blobs.push((mime.to_string(), d.to_vec()));
        }
    }

    let manifest: Option<Manifest> = files
        .iter()
        .find(|(p, _)| p == MANIFEST_PATH)
        .and_then(|(_, d)| serde_json::from_slice(d).ok());
    // 路徑 → 內容（上萬個檔案時不能每次都從頭找）
    let by_path: HashMap<&str, &[u8]> = files.iter().map(|(p, d)| (p.as_str(), *d)).collect();
    let text = |p: &str| -> Option<String> { by_path.get(p).map(|d| String::from_utf8_lossy(d).into_owned()) };
    // 留言（只有 manifest 的匯出才有，ID 跟原本一樣）
    let comments_of = |id: &str| -> Vec<J> {
        if manifest.is_none() {
            return vec![];
        }
        text(&format!("{COMMENTS_DIR}/{id}.json"))
            .and_then(|s| serde_json::from_str::<J>(&s).ok())
            .and_then(|j| j["threads"].as_array().cloned())
            .unwrap_or_default()
    };
    let db_dirs: HashSet<String> = files
        .iter()
        .filter(|(p, _)| p.ends_with("/_database.yaml") || p == "_database.yaml")
        .map(|(p, _)| dir_of(p).to_string())
        .collect();
    // 沒有 manifest 的一般資料夾（Obsidian vault）：正文裡的 Obsidian 語法轉成我們的
    let vault = (manifest.is_none() && !notion).then(|| crate::obsidian::Vault::new(files.iter().map(|(p, _)| p.as_str()), &db_dirs));

    // 2. 決定節點：有 manifest 用 manifest；沒有就從資料夾結構推出來
    struct PlanNode {
        id: String,
        kind: NodeKind,
        title: String,
        parent: String,
        order: String,
        path: String,
        rows: Vec<(String, String, String)>, // (id, 檔名, order)
        site: Option<(String, String, Vec<(String, String)>)>, // (資料夾, 入口, [(路徑, MIME)])
    }
    let mut nodes: Vec<PlanNode> = vec![];
    if let Some(m) = &manifest {
        for n in &m.nodes {
            let Some(kind) = NodeKind::parse(&n.kind) else { continue };
            if !crate::workspace::is_valid_doc_id(&n.id) {
                continue;
            }
            let file = n.path.rsplit('/').next().unwrap_or(&n.path);
            let title = file.strip_suffix(".md").or_else(|| file.strip_suffix(".html")).unwrap_or(file).to_string();
            nodes.push(PlanNode {
                id: n.id.clone(),
                kind,
                title,
                parent: n.parent.clone(),
                order: n.order.clone(),
                path: n.path.clone(),
                rows: n.rows.iter().map(|r| (r.id.clone(), r.path.clone(), r.order.clone())).collect(),
                site: n.site.as_ref().filter(|s| site_path_ok(&s.dir) && site_path_ok(&s.entry)).map(|s| {
                    (s.dir.clone(), s.entry.clone(), s.files.iter().filter(|(p, _)| site_path_ok(p)).map(|(p, m)| (p.clone(), m.clone())).collect())
                }),
            });
        }
    } else {
        let mut dirs: BTreeMap<String, String> = BTreeMap::new(); // path → id
        let ensure_dir = |path: &str, nodes: &mut Vec<PlanNode>, dirs: &mut BTreeMap<String, String>| -> String {
            let mut parent = String::new();
            let mut acc = String::new();
            for seg in path.split('/').filter(|s| !s.is_empty()) {
                acc = if acc.is_empty() { seg.to_string() } else { format!("{acc}/{seg}") };
                if let Some(id) = dirs.get(&acc) {
                    parent = id.clone();
                    continue;
                }
                let id = new_id();
                let kind = if db_dirs.contains(&acc) { NodeKind::Database } else { NodeKind::Folder };
                nodes.push(PlanNode { id: id.clone(), kind, title: seg.to_string(), parent: parent.clone(), order: String::new(), path: acc.clone(), rows: vec![], site: None });
                dirs.insert(acc.clone(), id.clone());
                parent = id;
            }
            parent
        };
        let mut sorted: Vec<&(String, &[u8])> =
            files.iter().filter(|(p, _)| (p.ends_with(".md") || p.ends_with(".html")) && !p.starts_with('.') && !p.contains("/.")).collect();
        sorted.sort_by(|a, b| a.0.cmp(&b.0));
        for d in &db_dirs {
            ensure_dir(d, &mut nodes, &mut dirs);
        }
        for (p, _) in sorted {
            let dir = dir_of(p);
            let file = p.rsplit('/').next().unwrap();
            let html = p.ends_with(".html");
            if db_dirs.contains(dir) {
                if html {
                    continue;
                }
                let db = dirs[dir].clone();
                if let Some(n) = nodes.iter_mut().find(|n| n.id == db) {
                    n.rows.push((new_id(), file.to_string(), String::new()));
                }
                continue;
            }
            let parent = ensure_dir(dir, &mut nodes, &mut dirs);
            nodes.push(PlanNode {
                id: new_id(),
                kind: if html { NodeKind::Html } else { NodeKind::Note },
                title: file.strip_suffix(".md").or_else(|| file.strip_suffix(".html")).unwrap_or(file).to_string(),
                parent,
                order: String::new(),
                path: p.clone(),
                rows: vec![],
                site: None,
            });
        }
        // 依目錄內的順序補上排序鍵
        let mut by_parent: BTreeMap<String, Vec<usize>> = BTreeMap::new();
        for (i, n) in nodes.iter().enumerate() {
            by_parent.entry(n.parent.clone()).or_default().push(i);
        }
        for idxs in by_parent.values() {
            for (k, i) in order_keys(idxs.len()).into_iter().zip(idxs) {
                nodes[*i].order = k;
            }
        }
        for n in nodes.iter_mut() {
            let keys = order_keys(n.rows.len());
            for (r, k) in n.rows.iter_mut().zip(keys) {
                r.2 = k;
            }
        }
    }

    // 3. Workspace Doc（檔案樹、人員清單）。人員在讀資料列時可能還會增加，所以最後才編碼。
    let tree = new_doc();
    let people_map = tree.get_or_insert_map("people");
    let labels_map = tree.get_or_insert_map(LABELS);
    {
        let map = tree.get_or_insert_map(NODES);
        let mut txn = tree.transact_mut();
        for n in &nodes {
            insert_node(&mut txn, &map, &NodeInfo { id: n.id.clone(), kind: n.kind, title: n.title.clone(), parent: n.parent.clone(), order: n.order.clone(), trashed: false });
        }
        // 標籤（第 5 版的 manifest 才有）：清單保留 ID，節點上貼著的標籤只留清單裡有的
        if let Some(m) = &manifest {
            let mut known = HashSet::new();
            for l in m.labels.iter().filter(|l| crate::workspace::is_valid_doc_id(&l.id) && !l.name.trim().is_empty()) {
                insert_label(&mut txn, &labels_map, l);
                known.insert(l.id.as_str());
            }
            for n in m.nodes.iter().filter(|n| !n.labels.is_empty()) {
                let tags: BTreeMap<String, String> = n.labels.iter().filter(|(id, _)| known.contains(id.as_str())).map(|(a, b)| (a.clone(), b.clone())).collect();
                set_node_labels(&mut txn, &map, &n.id, &tags);
            }
        }
    }
    // 名稱（小寫）→ 人員 ID
    let mut person_of: HashMap<String, String> = HashMap::new();
    let add_person = |id: &str, name: &str, color: &str, person_of: &mut HashMap<String, String>| {
        let m = people_map.insert(&mut tree.transact_mut(), id, MapPrelim::default());
        let mut txn = tree.transact_mut();
        m.insert(&mut txn, "name", name);
        if !color.is_empty() {
            m.insert(&mut txn, "color", color);
        }
        person_of.entry(name.trim().to_lowercase()).or_insert_with(|| id.to_string());
    };
    for p in manifest.as_ref().map(|m| m.people.as_slice()).unwrap_or_default() {
        if crate::workspace::is_valid_doc_id(&p.id) && !p.name.trim().is_empty() {
            add_person(&p.id, &p.name, &p.color, &mut person_of);
        }
    }

    // relation 用標題找資料列：先記下每個資料庫的 (標題 → rowId)
    let mut row_title_index: HashMap<String, HashMap<String, String>> = HashMap::new();
    for n in nodes.iter().filter(|n| n.kind == NodeKind::Database) {
        let mut m = HashMap::new();
        for (rid, file, _) in &n.rows {
            m.entry(file.strip_suffix(".md").unwrap_or(file).to_string()).or_insert(rid.clone());
        }
        row_title_index.insert(n.id.clone(), m);
    }

    // 4. 每個節點的文件
    for n in &nodes {
        match n.kind {
            NodeKind::Folder => {}
            NodeKind::Note => {
                let raw = text(&n.path).unwrap_or_default();
                let (fm, body) = parse_frontmatter(&raw);
                let d = new_doc();
                {
                    let props = d.get_or_insert_map(NOTE_PROPS);
                    let t = d.get_or_insert_text(NOTE_BODY);
                    let mut txn = d.transact_mut();
                    for (k, v) in &fm {
                        props.insert(&mut txn, k.as_str(), json_to_any(v));
                    }
                    let body = match &vault {
                        Some(v) => crate::obsidian::convert(&body, dir_of(&n.path), &n.path, v, &mut plan.warnings),
                        None => body,
                    };
                    t.insert(&mut txn, 0, &link_blobs(&body, dir_of(&n.path), &blob_of_path));
                }
                write_comments(&d, &comments_of(&n.id));
                plan.docs.push((n.id.clone(), encode_state(&d)));
                plan.notes += 1;
            }
            NodeKind::Html => {
                match &n.site {
                    None => plan.docs.push((n.id.clone(), body_doc(&text(&n.path).unwrap_or_default(), &[]))),
                    Some((dir, entry, listed)) => {
                        let d = new_doc();
                        d.get_or_insert_text(NOTE_BODY).insert(&mut d.transact_mut(), 0, &text(&format!("{dir}/{entry}")).unwrap_or_default());
                        let mut files = vec![];
                        for (p, mime) in listed {
                            // 匯出之後被刪掉的檔案：清單裡就不放了
                            let Some(data) = by_path.get(format!("{dir}/{p}").as_str()) else { continue };
                            plan.blobs.push((mime.clone(), data.to_vec()));
                            files.push((p.clone(), blob_id(data), mime.clone(), data.len()));
                        }
                        write_site(&d, entry, &files);
                        plan.docs.push((n.id.clone(), encode_state(&d)));
                    }
                }
                plan.notes += 1;
            }
            NodeKind::Database => {
                plan.databases += 1;
                let schema: J = text(&format!("{}/_database.yaml", n.path))
                    .and_then(|s| serde_json::from_str(&s).ok())
                    .unwrap_or_else(|| json!({ "props": [], "views": [] }));
                let d = new_doc();
                let mut props: Vec<J> = schema["props"].as_array().cloned().unwrap_or_default();
                if manifest.is_none() {
                    // 沒有 manifest 時 ID 都是新產生的：relation 的目標可以寫資料庫的路徑（Notion 匯入用）
                    for p in props.iter_mut() {
                        let Some(t) = p["target"].as_str() else { continue };
                        if let Some(db) = nodes.iter().find(|x| x.kind == NodeKind::Database && x.path == t) {
                            p["target"] = J::String(db.id.clone());
                        }
                    }
                }
                // 資料列的順序：`rowOrder`（檔名清單，Notion 匯入用），沒列到的排在後面
                let mut rows = n.rows.clone();
                if let Some(order) = schema["rowOrder"].as_array() {
                    let pos = |f: &str| order.iter().position(|o| o.as_str() == Some(f)).unwrap_or(usize::MAX);
                    rows.sort_by_key(|r| pos(&r.1));
                    for (r, k) in rows.iter_mut().zip(order_keys(n.rows.len())) {
                        r.2 = k;
                    }
                }
                let views: Vec<J> = schema["views"].as_array().cloned().unwrap_or_default();
                let schema_map = d.get_or_insert_map("schema");
                let views_map = d.get_or_insert_map("views");
                let rows_map = d.get_or_insert_map("rows");
                {
                    let mut txn = d.transact_mut();
                    for (r, list) in [(&schema_map, &props), (&views_map, &views)] {
                        for item in list.iter() {
                            let Some(id) = item["id"].as_str().filter(|s| !s.is_empty()) else { continue };
                            let m = r.insert(&mut txn, id, MapPrelim::default());
                            for (k, v) in item.as_object().unwrap() {
                                if k != "id" {
                                    m.insert(&mut txn, k.as_str(), json_to_any(v));
                                }
                            }
                        }
                    }
                    if !props.iter().any(|p| p["type"] == "title") {
                        let m = schema_map.insert(&mut txn, "title", MapPrelim::default());
                        m.insert(&mut txn, "name", "名稱");
                        m.insert(&mut txn, "type", "title");
                        m.insert(&mut txn, "order", "a0");
                    }
                }
                let by_name: HashMap<String, &J> = props.iter().filter_map(|p| Some((p["name"].as_str()?.to_lowercase(), p))).collect();
                let title_id = props.iter().find(|p| p["type"] == "title").and_then(|p| p["id"].as_str()).unwrap_or("title").to_string();
                for (rid, file, order) in &rows {
                    let path = format!("{}/{file}", n.path);
                    let (fm, body) = parse_frontmatter(&text(&path).unwrap_or_default());
                    let mut txn = d.transact_mut();
                    let m = rows_map.insert(&mut txn, rid.as_str(), MapPrelim::default());
                    m.insert(&mut txn, "_order", order.as_str());
                    m.insert(&mut txn, "_created", 0.0);
                    m.insert(&mut txn, title_id.as_str(), file.strip_suffix(".md").unwrap_or(file).to_string());
                    for (k, v) in &fm {
                        let Some(p) = by_name.get(&k.to_lowercase()) else {
                            plan.warnings.push(format!("{path}：未知的欄位「{k}」"));
                            continue;
                        };
                        let pid = p["id"].as_str().unwrap_or_default();
                        let opt_id = |name: &str| -> Option<String> {
                            p["options"].as_array()?.iter().find(|o| o["name"] == name)?.get("id")?.as_str().map(str::to_string)
                        };
                        let val: J = match p["type"].as_str().unwrap_or("") {
                            "select" => v.as_str().and_then(opt_id).map(J::String).unwrap_or(J::Null),
                            "multi_select" => {
                                // 手改的檔案可能把同一個選項寫兩次，匯入時只留一個
                                let mut seen = HashSet::new();
                                J::Array(
                                    v.as_array()
                                        .map(|a| {
                                            a.iter()
                                                .filter_map(|x| x.as_str())
                                                .filter_map(opt_id)
                                                .filter(|id| seen.insert(id.clone()))
                                                .map(J::String)
                                                .collect()
                                        })
                                        .unwrap_or_default(),
                                )
                            }
                            "relation" => {
                                let target = p["target"].as_str().unwrap_or("");
                                let idx = row_title_index.get(target);
                                // 去掉重複；「只能連一筆」只留第一筆
                                let limit = p["limit"].as_f64().filter(|n| *n >= 1.0).map_or(usize::MAX, |n| n as usize);
                                let mut seen = HashSet::new();
                                J::Array(
                                    v.as_array()
                                        .map(|a| {
                                            a.iter()
                                                .filter_map(|x| x.as_str())
                                                .map(|s| s.trim_start_matches("[[").trim_end_matches("]]"))
                                                .filter_map(|t| idx.and_then(|i| i.get(t)).cloned())
                                                .filter(|id| seen.insert(id.clone()))
                                                .take(limit)
                                                .map(J::String)
                                                .collect()
                                        })
                                        .unwrap_or_default(),
                                )
                            }
                            "person" => {
                                let mut seen = HashSet::new();
                                let mut ids = vec![];
                                for name in v.as_array().map(|a| a.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>()).unwrap_or_default() {
                                    if name.trim().is_empty() {
                                        continue;
                                    }
                                    let id = match person_of.get(&name.trim().to_lowercase()) {
                                        Some(id) => id.clone(),
                                        None => {
                                            let id = new_id();
                                            add_person(&id, name.trim(), "", &mut person_of);
                                            id
                                        }
                                    };
                                    if seen.insert(id.clone()) {
                                        ids.push(J::String(id));
                                    }
                                }
                                J::Array(ids)
                            }
                            "file" | "image" => {
                                let mut out = vec![];
                                for f in v.as_array().cloned().unwrap_or_default() {
                                    let (rel, name, mime) = match &f {
                                        J::String(p) => (p.clone(), p.rsplit('/').next().unwrap_or(p).to_string(), String::new()),
                                        J::Object(o) => (
                                            o.get("path").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                                            o.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                                            o.get("mime").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                                        ),
                                        _ => continue,
                                    };
                                    let full = join(&n.path, &rel);
                                    let Some(data) = by_path.get(full.as_str()).copied() else {
                                        plan.warnings.push(format!("{path}：找不到檔案「{rel}」"));
                                        continue;
                                    };
                                    let mime = if mime.is_empty() { mime_for_path(&full).unwrap_or("application/octet-stream").to_string() } else { mime };
                                    let id = match blob_of_path.get(&full) {
                                        Some(id) => id.clone(),
                                        None => {
                                            // 副檔名認不得的檔案（例如 .docx）不會在第 1 步被當成 blob，這裡補上
                                            let id = blob_id(data);
                                            blob_of_path.insert(full.clone(), id.clone());
                                            plan.blobs.push((mime.clone(), data.to_vec()));
                                            id
                                        }
                                    };
                                    let name = if name.is_empty() { rel.rsplit('/').next().unwrap_or("").to_string() } else { name };
                                    out.push(json!({ "id": id, "name": name, "mime": mime, "size": data.len() }));
                                }
                                J::Array(out)
                            }
                            "title" | "rollup" | "formula" => J::Null,
                            _ => v.clone(),
                        };
                        let empty = val.is_null() || val.as_array().is_some_and(|a| a.is_empty());
                        if !empty && !pid.is_empty() {
                            m.insert(&mut txn, pid, json_to_any(&val));
                        }
                    }
                    drop(txn);
                    let body = match &vault {
                        Some(v) => crate::obsidian::convert(&body, &n.path, &path, v, &mut plan.warnings),
                        None => body,
                    };
                    let body = link_blobs(&body, &n.path, &blob_of_path);
                    let comments = comments_of(rid);
                    if !body.is_empty() || !comments.is_empty() {
                        plan.docs.push((rid.clone(), body_doc(&body, &comments)));
                    }
                    plan.rows += 1;
                }
                plan.docs.push((n.id.clone(), encode_state(&d)));
            }
        }
    }
    plan.docs.push((WORKSPACE_DOC.to_string(), encode_state(&tree)));
    if plan.docs.len() > 100_000 {
        return Err(Error::Invalid("檔案太多".into()));
    }
    Ok(plan)
}

/// 把匯入計畫套用到 workspace（桌面版用；Web 版由 JS 逐一 pushUpdate / putBlob）。
pub fn apply_import(ws: &mut Workspace, plan: &ImportPlan) -> Result<()> {
    for (mime, data) in &plan.blobs {
        ws.put_blob(data, mime)?;
    }
    for (id, update) in &plan.docs {
        ws.apply_update(id, update)?;
    }
    Ok(())
}
