//! 全文搜尋：自己做的 n-gram 索引（桌面版和 Web 版共用同一份程式碼，結果一致）。
//!
//! - 中日韓文字切成兩個字一組（bigram），也記單字（查詢只有一個字時用）
//! - 拉丁文字以單字為單位、轉小寫；查詢時做前綴比對
//! - 候選結果最後一定用原文再比對一次，排除 n-gram 造成的誤判
//!
//! 索引在記憶體裡，查詢時才更新「有變動的文件」（workspace 會記錄哪些文件被改過）。
//! 索引會存起來（桌面版存在 SQLite，Web 版存在 IndexedDB），下次開啟時只重建上次存了之後改過的文件，
//! 不用把每份文件都讀出來。怎麼判斷「改過」見 [`Fingerprints`]。

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use yrs::{ReadTxn, Transact};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub enum HitKind {
    Note,
    Database,
    Row,
    /// HTML 頁面（索引的是去掉標籤後的文字）。
    Html,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    /// 筆記或資料庫是節點 ID；資料列是 rowId。
    pub id: String,
    pub kind: HitKind,
    pub title: String,
    pub snippet: String,
    /// 資料列所屬的資料庫。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub db_id: Option<String>,
    pub score: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Entry {
    pub id: String,
    pub kind: HitKind,
    pub title: String,
    pub body: String,
    pub db_id: Option<String>,
}

fn is_cjk(c: char) -> bool {
    matches!(c as u32,
        0x3040..=0x30FF | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0xAC00..=0xD7AF | 0x20000..=0x2FA1F)
}

/// 正規化：轉小寫（全形英數也轉成半形），搜尋和比對都用這個。
pub fn normalize(s: &str) -> String {
    s.chars()
        .map(|c| match c as u32 {
            0xFF01..=0xFF5E => char::from_u32(c as u32 - 0xFEE0).unwrap_or(c),
            _ => c,
        })
        .flat_map(char::to_lowercase)
        .collect()
}

/// 切成索引用的 token。
pub fn tokens(normalized: &str) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let chars: Vec<char> = normalized.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if is_cjk(c) {
            out.insert(c.to_string());
            if let Some(&n) = chars.get(i + 1) {
                if is_cjk(n) {
                    out.insert([c, n].iter().collect());
                }
            }
            i += 1;
        } else if c.is_alphanumeric() {
            let start = i;
            while i < chars.len() && chars[i].is_alphanumeric() && !is_cjk(chars[i]) {
                i += 1;
            }
            out.insert(chars[start..i].iter().collect());
        } else {
            i += 1;
        }
    }
    out
}

#[derive(Default)]
pub struct SearchIndex {
    entries: HashMap<String, (Entry, String, String)>, // id → (entry, 正規化標題, 正規化內文)
    postings: BTreeMap<String, HashSet<String>>,
    doc_tokens: HashMap<String, BTreeSet<String>>,
    /// id → (連結目標的正規化標題 → 出現連結的行)，給反向連結用
    links: HashMap<String, HashMap<String, Vec<String>>>,
    /// id → 沒完成的待辦（整行原文），給「我的任務」用
    tasks: HashMap<String, Vec<String>>,
}

impl SearchIndex {
    pub fn upsert(&mut self, e: Entry) {
        self.remove(&e.id);
        let nt = normalize(&e.title);
        let nb = normalize(&e.body);
        let toks: BTreeSet<String> = tokens(&nt).into_iter().chain(tokens(&nb)).collect();
        for t in &toks {
            self.postings.entry(t.clone()).or_default().insert(e.id.clone());
        }
        self.doc_tokens.insert(e.id.clone(), toks);
        let links = crate::links::group_by_target(crate::links::wikilinks(&e.body));
        if !links.is_empty() {
            self.links.insert(e.id.clone(), links);
        }
        if matches!(e.kind, HitKind::Note | HitKind::Row) {
            let tasks = crate::tasks::open_task_lines(&e.body, e.kind == HitKind::Row);
            if !tasks.is_empty() {
                self.tasks.insert(e.id.clone(), tasks);
            }
        }
        self.entries.insert(e.id.clone(), (e, nt, nb));
    }

    pub fn remove(&mut self, id: &str) {
        if let Some(toks) = self.doc_tokens.remove(id) {
            for t in toks {
                if let Some(set) = self.postings.get_mut(&t) {
                    set.remove(id);
                    if set.is_empty() {
                        self.postings.remove(&t);
                    }
                }
            }
        }
        self.entries.remove(id);
        self.links.remove(id);
        self.tasks.remove(id);
    }

    /// 有沒完成的待辦的項目。
    pub fn with_tasks(&self) -> impl Iterator<Item = (&Entry, &[String])> + '_ {
        self.tasks.iter().filter_map(|(id, lines)| Some((&self.entries.get(id)?.0, lines.as_slice())))
    }

    /// 正文裡有連到 target（正規化後的標題）的項目，以及出現連結的行。
    pub fn linking_to<'a>(&'a self, target: &'a str) -> impl Iterator<Item = (&'a Entry, &'a [String])> + 'a {
        self.links
            .iter()
            .filter_map(move |(id, by)| Some((&self.entries.get(id)?.0, by.get(target)?.as_slice())))
    }

    pub fn get(&self, id: &str) -> Option<&Entry> {
        self.entries.get(id).map(|(e, _, _)| e)
    }

    pub fn ids(&self) -> Vec<String> {
        self.entries.keys().cloned().collect()
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    fn candidates(&self, term: &str) -> HashSet<String> {
        let toks = tokens(term);
        let mut result: Option<HashSet<String>> = None;
        let cjk_bigram = toks.iter().any(|t| t.chars().count() == 2 && t.chars().all(is_cjk));
        for t in &toks {
            let is_cjk_tok = t.chars().all(is_cjk);
            // 有 bigram 時就不用單字（單字太常見，交集只會變慢）
            if is_cjk_tok && t.chars().count() == 1 && cjk_bigram {
                continue;
            }
            let set: HashSet<String> = if is_cjk_tok {
                self.postings.get(t).cloned().unwrap_or_default()
            } else {
                // 拉丁單字：前綴比對
                self.postings
                    .range(t.clone()..)
                    .take_while(|(k, _)| k.starts_with(t.as_str()))
                    .flat_map(|(_, v)| v.iter().cloned())
                    .collect()
            };
            result = Some(match result {
                None => set,
                Some(r) => r.intersection(&set).cloned().collect(),
            });
        }
        // 只有標點、空白之類沒有 token 的查詢：退回全部（之後由原文比對過濾）
        result.unwrap_or_else(|| self.entries.keys().cloned().collect())
    }

    /// 以空白分隔的每個詞都要出現（AND）。
    pub fn search(&self, query: &str, limit: usize) -> Vec<SearchHit> {
        let terms: Vec<String> = normalize(query).split_whitespace().map(str::to_string).collect();
        if terms.is_empty() {
            return vec![];
        }
        let mut cand: Option<HashSet<String>> = None;
        for t in &terms {
            let c = self.candidates(t);
            cand = Some(match cand {
                None => c,
                Some(r) => r.intersection(&c).cloned().collect(),
            });
        }
        let mut hits: Vec<SearchHit> = cand
            .unwrap_or_default()
            .into_iter()
            .filter_map(|id| {
                let (e, nt, nb) = self.entries.get(&id)?;
                let mut score = 0.0;
                for t in &terms {
                    let in_title = nt.matches(t.as_str()).count();
                    let in_body = nb.matches(t.as_str()).count();
                    if in_title + in_body == 0 {
                        return None; // n-gram 誤判
                    }
                    score += in_title as f64 * 10.0 + (in_body as f64).min(20.0);
                    if nt == t {
                        score += 50.0;
                    }
                }
                if e.kind != HitKind::Row {
                    score += 1.0;
                }
                Some(SearchHit {
                    id: e.id.clone(),
                    kind: e.kind,
                    title: e.title.clone(),
                    snippet: snippet(&e.body, nb, &terms[0]),
                    db_id: e.db_id.clone(),
                    score,
                })
            })
            .collect();
        hits.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap().then_with(|| a.title.cmp(&b.title)));
        hits.truncate(limit);
        hits
    }
}

/// 第一個符合的地方前後各取一段，壓成一行。
fn snippet(original: &str, normalized: &str, term: &str) -> String {
    let orig: Vec<char> = original.chars().collect();
    let norm: Vec<char> = normalized.chars().collect();
    // 正規化可能改變字元數（極少數字元的小寫會變成多個字元），對不上時就從頭開始。
    let pos = if orig.len() == norm.len() {
        normalized.find(term).map(|b| normalized[..b].chars().count()).unwrap_or(0)
    } else {
        0
    };
    let start = pos.saturating_sub(30);
    let end = (pos + term.chars().count() + 50).min(orig.len());
    let mut s: String = orig[start..end].iter().collect::<String>().split_whitespace().collect::<Vec<_>>().join(" ");
    if start > 0 {
        s.insert(0, '…');
    }
    if end < orig.len() {
        s.push('…');
    }
    s
}

// ── 從 workspace 的文件建立索引 ──

/// 索引狀態：哪些文件改過、資料列屬於哪個資料庫。
#[derive(Default)]
pub struct IndexState {
    pub(crate) index: SearchIndex,
    pub(crate) dirty: HashSet<String>,
    built: bool,
    /// dbId → 它的 rowId
    rows_of: HashMap<String, Vec<String>>,
    /// rowId → dbId
    owner: HashMap<String, String>,
    /// Host 交來的、上次存下來的索引（Web 版從 IndexedDB 讀出來）；第一次建立索引時才用。
    restore: Option<Vec<u8>>,
    /// 上次存了之後索引有沒有變。
    unsaved: bool,
}

/// 存下來的索引的格式版本。分詞規則（[`tokens`]、[`normalize`]）或索引內容改了要加一，舊的會被丟掉重建。
/// 頁面正文要索引的文字：筆記是 Markdown 原文，HTML 頁面去掉標籤、`<script>`、`<style>`。
fn page_text(kind: crate::schema::NodeKind, body: String) -> (HitKind, String) {
    match kind {
        crate::schema::NodeKind::Html => (HitKind::Html, html_text(&body)),
        _ => (HitKind::Note, body),
    }
}

/// HTML 裡看得到的文字（粗略）：去掉註解、`<script>`、`<style>` 和標籤，解開常見的字元參照。
pub fn html_text(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let mut out = String::with_capacity(html.len());
    let mut i = 0;
    let bytes = html.as_bytes();
    while i < bytes.len() {
        if bytes[i] == b'<' {
            let rest = &lower[i..];
            let skip_to = |end: &str| rest.find(end).map(|p| i + p + end.len()).unwrap_or(bytes.len());
            i = if rest.starts_with("<!--") {
                skip_to("-->")
            } else if rest.starts_with("<script") {
                skip_to("</script>")
            } else if rest.starts_with("<style") {
                skip_to("</style>")
            } else {
                // 標籤換成空白，免得前後兩個字黏在一起
                out.push(' ');
                skip_to(">")
            };
            continue;
        }
        let next = html[i..].find('<').map(|p| i + p).unwrap_or(bytes.len());
        out.push_str(&html[i..next]);
        i = next;
    }
    let out = out.replace("&nbsp;", " ").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&#39;", "'").replace("&amp;", "&");
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 存下來的索引格式（含快取的連結解析結果）。解析規則改了也要加一，舊的索引才會重建。
/// 2：表格裡 `[[標題\|…]]` 跳脫用的 `\` 不算標題（v0.34）。
/// 3：資料列的欄位文字固定一行（待辦從第二行開始找，v0.39）。
const SAVED_VERSION: u32 = 3;

/// 怎麼判斷一份文件在存了索引之後改過。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "mode", content = "docs", rename_all = "camelCase")]
enum Fingerprints {
    /// 儲存層的修改計數（桌面版的 SQLite）：不用把文件讀出來就知道改過沒有。
    Rev(HashMap<String, u64>),
    /// 文件內容的摘要（state vector + delete set）：儲存層沒有修改計數時用（Web 版的文件開啟時都已經在記憶體裡）。
    Content(HashMap<String, u64>),
}

#[derive(Serialize, Deserialize)]
struct Saved {
    v: u32,
    fingerprints: Fingerprints,
    entries: Vec<Entry>,
    rows_of: HashMap<String, Vec<String>>,
}

/// 文件內容的摘要：插入過什麼（state vector）+ 刪掉了什麼（delete set）。跟順序、載入方式無關，
/// 同樣的內容在哪台裝置、哪次開啟算出來都一樣。
fn content_fingerprint(doc: &yrs::Doc) -> u64 {
    let snap = doc.transact().snapshot();
    let mut h = Sha256::new();
    let mut sv: Vec<(u64, u32)> = snap.state_map.iter().map(|(c, k)| (c.get(), *k)).collect();
    sv.sort_unstable();
    for (c, k) in sv {
        h.update(c.to_le_bytes());
        h.update(k.to_le_bytes());
    }
    h.update([0xff]);
    for (client, ranges) in snap.delete_set.iter() {
        // 同樣的刪除可能被切成不同的區段（看 block 怎麼分），先排序、合併相鄰的
        let mut rs: Vec<std::ops::Range<u32>> = ranges.iter().cloned().collect();
        rs.sort_unstable_by_key(|r| r.start);
        let mut merged: Vec<std::ops::Range<u32>> = Vec::new();
        for r in rs.into_iter().filter(|r| r.start < r.end) {
            match merged.last_mut() {
                Some(last) if r.start <= last.end => last.end = last.end.max(r.end),
                _ => merged.push(r),
            }
        }
        if merged.is_empty() {
            continue;
        }
        h.update(client.get().to_le_bytes());
        for r in merged {
            h.update(r.start.to_le_bytes());
            h.update(r.end.to_le_bytes());
        }
        h.update([0xfe]);
    }
    let d = h.finalize();
    u64::from_le_bytes(d[..8].try_into().unwrap())
}

fn row_text(snap: &crate::db::model::DatabaseSnapshot, row: &crate::db::model::RowData) -> String {
    use crate::db::model::{stored_value, PropKind};
    let mut parts = Vec::new();
    for p in &snap.props {
        if matches!(p.kind, PropKind::Title | PropKind::Relation | PropKind::Rollup | PropKind::Formula | PropKind::Checkbox) {
            continue;
        }
        let v = stored_value(p, row.values.get(&p.id));
        if !v.is_empty() {
            parts.push(v.display());
        }
    }
    // 固定一行：正文從第二行開始（待辦、連結的解析靠這個跳過欄位文字）
    parts.join(" ").replace(['\r', '\n'], " ")
}

impl crate::Workspace {
    /// 目前每份文件的指紋（跟存下來的比，就知道哪些改過）。
    fn fingerprints(&mut self) -> crate::Result<Fingerprints> {
        let ids = self.list_docs()?;
        if let Some(revs) = self.store().doc_revisions()? {
            return Ok(Fingerprints::Rev(ids.into_iter().map(|id| {
                let r = revs.get(&id).copied().unwrap_or(0);
                (id, r)
            }).collect()));
        }
        let mut out = HashMap::new();
        for id in ids {
            let fp = content_fingerprint(self.doc(&id)?);
            out.insert(id, fp);
        }
        Ok(Fingerprints::Content(out))
    }

    /// 第一次建立索引：有存下來的索引就載入，只把之後改過的文件標成要重建；沒有（或格式不對）就全部重建。
    fn start_index(&mut self) -> crate::Result<()> {
        use crate::schema::WORKSPACE_DOC;
        self.search.built = true;
        let saved = match self.search.restore.take() {
            Some(b) => Some(b),
            None => self.store().load_search_index()?,
        };
        let saved = saved.and_then(|b| serde_json::from_slice::<Saved>(&b).ok()).filter(|s| s.v == SAVED_VERSION);
        let now = self.fingerprints()?;
        let restored = match (saved, &now) {
            (Some(s), Fingerprints::Rev(cur)) if matches!(s.fingerprints, Fingerprints::Rev(_)) => Some((s, cur)),
            (Some(s), Fingerprints::Content(cur)) if matches!(s.fingerprints, Fingerprints::Content(_)) => Some((s, cur)),
            _ => None,
        };
        let Some((saved, cur)) = restored else {
            // 全部重建
            self.search.dirty.extend(self.list_docs()?);
            self.search.dirty.insert(WORKSPACE_DOC.to_string());
            self.search.unsaved = true;
            return Ok(());
        };
        let (Fingerprints::Rev(old) | Fingerprints::Content(old)) = &saved.fingerprints;
        let changed: HashSet<String> = cur.iter().filter(|(id, fp)| old.get(*id) != Some(fp)).map(|(id, _)| id.clone()).collect();
        // 修改計數：開啟之後才改的文件計數也變了，已經算在 changed 裡；記憶體裡的標記留著也沒關係。
        // 內容摘要：Web 版開啟時每份文件都被 hydrate 標成改過，要換成真的有變的。
        match now {
            Fingerprints::Rev(_) => self.search.dirty.extend(changed),
            Fingerprints::Content(_) => self.search.dirty = changed,
        }
        for e in saved.entries {
            self.search.index.upsert(e);
        }
        for (db, rows) in &saved.rows_of {
            for r in rows {
                self.search.owner.insert(r.clone(), db.clone());
            }
        }
        self.search.rows_of = saved.rows_of;
        Ok(())
    }

    pub(crate) fn refresh_index(&mut self) -> crate::Result<()> {
        use crate::schema::{note_body, read_nodes, NodeKind, WORKSPACE_DOC};
        if !self.search.built {
            self.start_index()?;
        }
        if self.search.dirty.is_empty() {
            return Ok(());
        }
        self.search.unsaved = true;
        let dirty = std::mem::take(&mut self.search.dirty);
        let tree_dirty = dirty.contains(WORKSPACE_DOC);
        let nodes = read_nodes(self.doc(WORKSPACE_DOC)?);
        let live: HashSet<&str> = nodes.iter().map(|n| n.id.as_str()).collect();

        for n in &nodes {
            match n.kind {
                NodeKind::Note | NodeKind::Html if dirty.contains(&n.id) => {
                    let (kind, body) = page_text(n.kind, note_body(self.doc(&n.id)?));
                    self.search.index.upsert(Entry { id: n.id.clone(), kind, title: n.title.clone(), body, db_id: None });
                }
                NodeKind::Note | NodeKind::Html if tree_dirty => {
                    // 檔案樹改了（例如改名）但正文沒改：沿用索引裡的正文，不用把文件讀出來
                    let (kind, _) = page_text(n.kind, String::new());
                    let body = match self.search.index.get(&n.id) {
                        Some(e) if e.title == n.title && e.kind == kind => continue,
                        Some(e) if e.kind == kind => e.body.clone(),
                        _ => page_text(n.kind, note_body(self.doc(&n.id)?)).1,
                    };
                    self.search.index.upsert(Entry { id: n.id.clone(), kind, title: n.title.clone(), body, db_id: None });
                }
                NodeKind::Database => {
                    let unchanged = self.search.index.get(&n.id).is_some_and(|e| e.title == n.title && e.kind == HitKind::Database);
                    if (tree_dirty || dirty.contains(&n.id)) && !unchanged {
                        self.search.index.upsert(Entry { id: n.id.clone(), kind: HitKind::Database, title: n.title.clone(), body: String::new(), db_id: None });
                    }
                    let known = self.search.rows_of.get(&n.id);
                    let rows_changed = dirty.contains(&n.id) || known.is_none();
                    if !rows_changed && !known.is_some_and(|rows| rows.iter().any(|r| dirty.contains(r))) {
                        continue; // 資料庫和它的資料列都沒改：不用算 snapshot
                    }
                    let snap = crate::db::snapshot(self, &n.id)?;
                    let ids: Vec<String> = snap.rows.iter().map(|r| r.id.clone()).collect();
                    for r in &snap.rows {
                        if rows_changed || dirty.contains(&r.id) {
                            let body = note_body(self.doc(&r.id)?);
                            let text = format!("{}\n{}", row_text(&snap, r), body);
                            self.search.index.upsert(Entry { id: r.id.clone(), kind: HitKind::Row, title: snap.row_title(r), body: text, db_id: Some(n.id.clone()) });
                            self.search.owner.insert(r.id.clone(), n.id.clone());
                        }
                    }
                    if let Some(old) = self.search.rows_of.insert(n.id.clone(), ids.clone()) {
                        let keep: HashSet<&String> = ids.iter().collect();
                        for gone in old.iter().filter(|x| !keep.contains(x)) {
                            self.search.index.remove(gone);
                            self.search.owner.remove(gone);
                        }
                    }
                }
                _ => {}
            }
        }
        // 已經不在樹上的節點（永久刪除），以及它們的資料列
        for id in self.search.index.ids() {
            let orphan = match self.search.owner.get(&id) {
                Some(db) => !live.contains(db.as_str()),
                None => !live.contains(id.as_str()),
            };
            if orphan {
                self.search.index.remove(&id);
                if let Some(db) = self.search.owner.remove(&id) {
                    self.search.rows_of.remove(&db);
                }
            }
        }
        Ok(())
    }

    /// 給 Host 用：上次存下來的索引（Web 版從 IndexedDB 讀出來）。要在第一次搜尋之前呼叫。
    pub fn restore_search_index(&mut self, data: Vec<u8>) {
        if !self.search.built {
            self.search.restore = Some(data);
        }
    }

    /// 索引在上次存了之後有變的話，更新到最新並回傳要存的內容；還沒用過搜尋或沒有變就回傳 `None`。
    pub fn search_index_snapshot(&mut self) -> crate::Result<Option<Vec<u8>>> {
        if !self.search.built {
            return Ok(None);
        }
        self.refresh_index()?;
        if !self.search.unsaved {
            return Ok(None);
        }
        // 指紋要跟索引的內容對得上：refresh 之後 dirty 是空的，記憶體裡的文件就是索引的內容
        let saved = Saved {
            v: SAVED_VERSION,
            fingerprints: self.fingerprints()?,
            entries: self.search.index.entries.values().map(|(e, _, _)| e.clone()).collect(),
            rows_of: self.search.rows_of.clone(),
        };
        self.search.unsaved = false;
        Ok(Some(serde_json::to_vec(&saved).map_err(|e| crate::Error::Store(e.to_string()))?))
    }

    /// 把索引存進儲存層（桌面版的 SQLite）。有存的話回傳 `true`。
    pub fn save_search_index(&mut self) -> crate::Result<bool> {
        let Some(data) = self.search_index_snapshot()? else { return Ok(false) };
        if let Err(e) = self.store_mut().save_search_index(&data) {
            self.search.unsaved = true;
            return Err(e);
        }
        Ok(true)
    }

    /// 判斷節點是否在垃圾桶裡（自己或任何一個祖先被丟進垃圾桶）。
    pub(crate) fn trash_checker(&mut self) -> crate::Result<impl Fn(&str) -> bool + use<>> {
        use crate::schema::{read_nodes, WORKSPACE_DOC};
        let by_id: HashMap<String, crate::schema::NodeInfo> = read_nodes(self.doc(WORKSPACE_DOC)?).into_iter().map(|n| (n.id.clone(), n)).collect();
        Ok(move |id: &str| {
            let mut cur = by_id.get(id);
            let mut guard = 0;
            while let Some(n) = cur {
                if n.trashed {
                    return true;
                }
                guard += 1;
                if guard > 1000 {
                    break;
                }
                cur = by_id.get(n.parent.as_str());
            }
            false
        })
    }

    /// 全文搜尋。垃圾桶裡的項目（含祖先在垃圾桶的）不會出現在結果裡。
    pub fn search(&mut self, query: &str, limit: usize) -> crate::Result<Vec<SearchHit>> {
        self.refresh_index()?;
        let trashed = self.trash_checker()?;
        Ok(self
            .search
            .index
            .search(query, limit * 2)
            .into_iter()
            .filter(|h| !trashed(h.db_id.as_deref().unwrap_or(&h.id)))
            .take(limit)
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn html_text_drops_tags_scripts_and_styles() {
        let html = "<!doctype html><html><head><style>h1{color:red}</style><script>let a = '<b>不要</b>'</script></head>\
                    <body><h1>季度&amp;報告</h1><p>營收<b>成長</b>&lt;20%</p><!-- 註解 --></body></html>";
        assert_eq!(html_text(html), "季度&報告 營收 成長 <20%");
    }

    fn idx() -> SearchIndex {
        let mut i = SearchIndex::default();
        let e = |id: &str, title: &str, body: &str| Entry { id: id.into(), kind: HitKind::Note, title: title.into(), body: body.into(), db_id: None };
        i.upsert(e("a", "會議記錄", "今天討論了資料庫的設計，決定使用 CRDT。"));
        i.upsert(e("b", "購物清單", "牛奶、雞蛋、Apple 蘋果"));
        i.upsert(e("c", "Project Plan", "Milestones: M0 skeleton, M1 editor. 中文混合 English 內容"));
        i
    }

    fn ids(h: Vec<SearchHit>) -> Vec<String> {
        h.into_iter().map(|h| h.id).collect()
    }

    #[test]
    fn cjk_bigram_and_single_char() {
        let i = idx();
        assert_eq!(ids(i.search("資料庫", 10)), vec!["a"]);
        assert_eq!(ids(i.search("牛奶", 10)), vec!["b"]);
        assert_eq!(ids(i.search("蛋", 10)), vec!["b"]);
        assert!(i.search("資庫", 10).is_empty(), "bigram 誤判要被原文比對排除");
    }

    #[test]
    fn latin_prefix_case_insensitive() {
        let i = idx();
        assert_eq!(ids(i.search("mile", 10)), vec!["c"]);
        assert_eq!(ids(i.search("APPLE", 10)), vec!["b"]);
        assert_eq!(ids(i.search("ｃｒｄｔ", 10)), vec!["a"], "全形英文也找得到");
        assert_eq!(ids(i.search("crdt", 10)), vec!["a"]);
    }

    #[test]
    fn multiple_terms_and_ranking() {
        let i = idx();
        assert_eq!(ids(i.search("中文 english", 10)), vec!["c"]);
        assert!(i.search("牛奶 crdt", 10).is_empty());
        let mut j = idx();
        j.upsert(Entry { id: "d".into(), kind: HitKind::Note, title: "資料庫".into(), body: "".into(), db_id: None });
        assert_eq!(ids(j.search("資料庫", 10)), vec!["d", "a"], "標題完全符合排最前面");
    }

    #[test]
    fn update_and_remove() {
        let mut i = idx();
        i.upsert(Entry { id: "a".into(), kind: HitKind::Note, title: "會議記錄".into(), body: "改成別的內容".into(), db_id: None });
        assert!(i.search("資料庫", 10).is_empty());
        assert_eq!(ids(i.search("別的", 10)), vec!["a"]);
        i.remove("a");
        assert!(i.search("會議", 10).is_empty());
        assert_eq!(i.len(), 2);
    }

    #[test]
    fn snippets() {
        let i = idx();
        let h = &i.search("crdt", 1)[0];
        assert!(h.snippet.contains("CRDT"), "{}", h.snippet);
        let long = format!("{}關鍵字{}", "前".repeat(100), "後".repeat(100));
        let mut j = SearchIndex::default();
        j.upsert(Entry { id: "x".into(), kind: HitKind::Note, title: "t".into(), body: long, db_id: None });
        let s = &j.search("關鍵字", 1)[0].snippet;
        assert!(s.starts_with('…') && s.ends_with('…') && s.contains("關鍵字"));
    }
}
