//! 全文搜尋：自己做的 n-gram 索引（桌面版和 Web 版共用同一份程式碼，結果一致）。
//!
//! - 中日韓文字切成兩個字一組（bigram），也記單字（查詢只有一個字時用）
//! - 拉丁文字以單字為單位、轉小寫；查詢時做前綴比對
//! - 候選結果最後一定用原文再比對一次，排除 n-gram 造成的誤判
//!
//! 索引在記憶體裡，查詢時才更新「有變動的文件」（workspace 會記錄哪些文件被改過）。

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub enum HitKind {
    Note,
    Database,
    Row,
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

#[derive(Debug, Clone)]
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
    }

    /// 正文裡有連到 target（正規化後的標題）的項目，以及出現連結的行。
    pub fn linking_to<'a>(&'a self, target: &'a str) -> impl Iterator<Item = (&'a Entry, &'a [String])> + 'a {
        self.links
            .iter()
            .filter_map(move |(id, by)| Some((&self.entries.get(id)?.0, by.get(target)?.as_slice())))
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
    parts.join(" ")
}

impl crate::Workspace {
    pub(crate) fn refresh_index(&mut self) -> crate::Result<()> {
        use crate::schema::{note_body, read_nodes, NodeKind, WORKSPACE_DOC};
        if !self.search.built {
            let all = self.list_docs()?;
            self.search.dirty.extend(all);
            self.search.dirty.insert(WORKSPACE_DOC.to_string());
            self.search.built = true;
        }
        if self.search.dirty.is_empty() {
            return Ok(());
        }
        let dirty = std::mem::take(&mut self.search.dirty);
        let tree_dirty = dirty.contains(WORKSPACE_DOC);
        let nodes = read_nodes(self.doc(WORKSPACE_DOC)?);
        let live: HashSet<&str> = nodes.iter().map(|n| n.id.as_str()).collect();

        for n in &nodes {
            match n.kind {
                NodeKind::Note if tree_dirty || dirty.contains(&n.id) => {
                    let body = note_body(self.doc(&n.id)?);
                    self.search.index.upsert(Entry { id: n.id.clone(), kind: HitKind::Note, title: n.title.clone(), body, db_id: None });
                }
                NodeKind::Database => {
                    if tree_dirty || dirty.contains(&n.id) {
                        self.search.index.upsert(Entry { id: n.id.clone(), kind: HitKind::Database, title: n.title.clone(), body: String::new(), db_id: None });
                    }
                    let rows_changed = dirty.contains(&n.id) || !self.search.rows_of.contains_key(&n.id);
                    let snap = crate::db::model::read_database(&n.id, self.doc(&n.id)?);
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
