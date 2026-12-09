//! 全文搜尋：自己做的 n-gram 索引（桌面版和 Web 版共用同一份程式碼，結果一致）。
//!
//! - 中日韓文字切成兩個字一組（bigram），也記單字（查詢只有一個字時用）
//! - 拉丁文字以單字為單位、轉小寫；查詢時做前綴比對
//! - 候選結果最後一定用原文再比對一次，排除 n-gram 造成的誤判
//!
//! 索引在記憶體裡，查詢時才更新「有變動的文件」（workspace 會記錄哪些文件被改過）。
//! 索引會存起來（桌面版存在 SQLite，Web 版存在 IndexedDB），下次開啟時只重建上次存了之後改過的文件，
//! 不用把每份文件都讀出來。怎麼判斷「改過」見 [`Fingerprints`]。

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::ops::Bound;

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
    /// 這一筆裡命中的字（正規化過：小寫、半形），畫面上用來標出標題和片段裡符合的地方。
    pub terms: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Entry {
    pub id: String,
    pub kind: HitKind,
    pub title: String,
    pub body: String,
    pub db_id: Option<String>,
    /// 資料列的欄位（名稱、顯示的文字），搜尋結果用來標示是哪個欄位命中。內容也在 `body` 的第一行。
    #[serde(default)]
    pub fields: Vec<(String, String)>,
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

/// 切成索引用的 token 並數每個出現幾次。第二個值是長度（中日韓一個字算一、其他一個單字算一），
/// 排序時用來校正長短文。
pub fn token_counts(normalized: &str) -> (HashMap<String, u32>, u32) {
    let mut out: HashMap<String, u32> = HashMap::new();
    let mut len = 0;
    let chars: Vec<char> = normalized.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if is_cjk(c) {
            *out.entry(c.to_string()).or_default() += 1;
            len += 1;
            if let Some(&n) = chars.get(i + 1) {
                if is_cjk(n) {
                    *out.entry([c, n].iter().collect()).or_default() += 1;
                }
            }
            i += 1;
        } else if c.is_alphanumeric() {
            let start = i;
            while i < chars.len() && chars[i].is_alphanumeric() && !is_cjk(chars[i]) {
                i += 1;
            }
            *out.entry(chars[start..i].iter().collect()).or_default() += 1;
            len += 1;
        } else {
            i += 1;
        }
    }
    (out, len)
}

/// 切成索引用的 token。
pub fn tokens(normalized: &str) -> BTreeSet<String> {
    token_counts(normalized).0.into_keys().collect()
}

/// 查詢裡的一個詞要查哪些 token：有 bigram 時就不用單字（單字太常見，只會拉進不相關的結果）。
fn query_tokens(term: &str) -> Vec<String> {
    let toks = tokens(term);
    let has_bigram = toks.iter().any(|t| t.chars().count() == 2 && t.chars().all(is_cjk));
    toks.into_iter().filter(|t| !(has_bigram && t.chars().count() == 1 && t.chars().all(is_cjk))).collect()
}

/// 一個 token 在一份文件的標題、內文各出現幾次。
#[derive(Debug, Default, Clone, Copy)]
struct Tf {
    title: u32,
    body: u32,
}

// BM25F 的參數。標題命中比內文重要；標題都很短，長度校正輕一點。
const K1: f64 = 1.2;
const B_BODY: f64 = 0.75;
const B_TITLE: f64 = 0.3;
const TITLE_WEIGHT: f64 = 4.0;
/// 查詢的每個詞都原樣出現（以前「全部都要符合」的結果）：一定排在只符合一部分的前面。
const FULL_BONUS: f64 = 1000.0;
/// 標題就是查詢的詞。
const EXACT_TITLE_BONUS: f64 = 100.0;
/// 只符合一部分的結果，分數不到最高分的這個比例就不列（整句問話裡「什麼」「哪裡」這種詞會拉進一堆不相關的）。
const PARTIAL_CUTOFF: f64 = 0.25;
/// 查詢最多用幾個 token（用一個 u64 記每份文件命中了哪些）。
const MAX_QUERY_TOKENS: usize = 64;

#[derive(Default)]
pub struct SearchIndex {
    entries: HashMap<String, (Entry, String, String)>, // id → (entry, 正規化標題, 正規化內文)
    postings: BTreeMap<String, HashMap<String, Tf>>,
    doc_tokens: HashMap<String, BTreeSet<String>>,
    /// id → (標題長度, 內文長度)，單位見 [`token_counts`]
    lens: HashMap<String, (u32, u32)>,
    /// 所有文件的標題、內文長度加總（算平均長度）
    total_len: (u64, u64),
    /// id → (連結目標的正規化標題 → 出現連結的行)，給反向連結用
    links: HashMap<String, HashMap<String, Vec<String>>>,
    /// id → 沒完成的待辦（整行原文），給「我的任務」用
    tasks: HashMap<String, Vec<String>>,
    /// 正文裡可能有複習卡片的項目（見 cards.rs），給「複習」頁用
    cards: HashSet<String>,
}

impl SearchIndex {
    pub fn upsert(&mut self, e: Entry) {
        self.remove(&e.id);
        let nt = normalize(&e.title);
        let nb = normalize(&e.body);
        let (title_toks, title_len) = token_counts(&nt);
        let (body_toks, body_len) = token_counts(&nb);
        let mut toks = BTreeSet::new();
        for (t, n) in title_toks {
            self.postings.entry(t.clone()).or_default().entry(e.id.clone()).or_default().title = n;
            toks.insert(t);
        }
        for (t, n) in body_toks {
            self.postings.entry(t.clone()).or_default().entry(e.id.clone()).or_default().body = n;
            toks.insert(t);
        }
        self.doc_tokens.insert(e.id.clone(), toks);
        self.lens.insert(e.id.clone(), (title_len, body_len));
        self.total_len.0 += u64::from(title_len);
        self.total_len.1 += u64::from(body_len);
        let links = crate::links::group_by_target(crate::links::wikilinks(&e.body));
        if !links.is_empty() {
            self.links.insert(e.id.clone(), links);
        }
        if matches!(e.kind, HitKind::Note | HitKind::Row) {
            let tasks = crate::tasks::open_task_lines(&e.body, e.kind == HitKind::Row);
            if !tasks.is_empty() {
                self.tasks.insert(e.id.clone(), tasks);
            }
            if crate::cards::has_cards(&e.body, e.kind == HitKind::Row) {
                self.cards.insert(e.id.clone());
            }
        }
        self.entries.insert(e.id.clone(), (e, nt, nb));
    }

    pub fn remove(&mut self, id: &str) {
        if let Some(toks) = self.doc_tokens.remove(id) {
            for t in toks {
                if let Some(docs) = self.postings.get_mut(&t) {
                    docs.remove(id);
                    if docs.is_empty() {
                        self.postings.remove(&t);
                    }
                }
            }
        }
        if let Some((t, b)) = self.lens.remove(id) {
            self.total_len.0 -= u64::from(t);
            self.total_len.1 -= u64::from(b);
        }
        self.entries.remove(id);
        self.links.remove(id);
        self.tasks.remove(id);
        self.cards.remove(id);
    }

    /// 正文裡可能有複習卡片的項目。
    pub fn with_cards(&self) -> impl Iterator<Item = &Entry> + '_ {
        self.cards.iter().filter_map(|id| Some(&self.entries.get(id)?.0))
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

    /// 有這個 token 的文件。中日韓要一模一樣；其他文字做前綴比對（`mile` 找得到 `milestones`），
    /// 同一份文件命中好幾個單字時次數加起來。
    fn postings_for(&self, tok: &str) -> Cow<'_, HashMap<String, Tf>> {
        if tok.chars().all(is_cjk) {
            return match self.postings.get(tok) {
                Some(p) => Cow::Borrowed(p),
                None => Cow::Owned(HashMap::new()),
            };
        }
        let mut hit = self.postings.range::<str, _>((Bound::Included(tok), Bound::Unbounded)).take_while(|(k, _)| k.starts_with(tok));
        let Some((_, first)) = hit.next() else { return Cow::Owned(HashMap::new()) };
        let Some((_, second)) = hit.next() else { return Cow::Borrowed(first) };
        let mut out = first.clone();
        for docs in std::iter::once(second).chain(hit.map(|(_, d)| d)) {
            for (id, tf) in docs {
                let e = out.entry(id.clone()).or_default();
                e.title += tf.title;
                e.body += tf.body;
            }
        }
        Cow::Owned(out)
    }

    /// 依相關程度排序（BM25F：標題和內文分開算）。查詢可以是幾個關鍵字，也可以是一整句話：
    /// 只要有一部分符合就會出現，符合越多、符合的詞越少見排越前面；每個詞（空白分隔）都原樣出現的一定排最前面。
    pub fn search(&self, query: &str, limit: usize) -> Vec<SearchHit> {
        let terms: Vec<String> = normalize(query).split_whitespace().map(str::to_string).collect();
        if terms.is_empty() || limit == 0 {
            return vec![];
        }
        let mut qtoks: Vec<String> = Vec::new();
        let mut of_term: Vec<Vec<usize>> = Vec::new(); // 每個詞用到 qtoks 的哪幾個
        for t in &terms {
            let mut mine = Vec::new();
            for q in query_tokens(t) {
                let i = match qtoks.iter().position(|x| *x == q) {
                    Some(i) => i,
                    None if qtoks.len() < MAX_QUERY_TOKENS => {
                        qtoks.push(q);
                        qtoks.len() - 1
                    }
                    None => continue,
                };
                mine.push(i);
            }
            of_term.push(mine);
        }
        let literal = |nt: &str, nb: &str| terms.iter().all(|t| nt.contains(t.as_str()) || nb.contains(t.as_str()));

        // id → (分數, 命中了哪些 token)
        let mut acc: HashMap<&str, (f64, u64)> = HashMap::new();
        let mut idf = vec![0.0; qtoks.len()];
        if qtoks.is_empty() {
            // 只有標點之類沒有 token 的查詢：直接比對原文
            for (id, (_, nt, nb)) in &self.entries {
                if literal(nt, nb) {
                    acc.insert(id.as_str(), (0.0, 0));
                }
            }
        } else {
            let n = self.entries.len() as f64;
            let avg_title = (self.total_len.0 as f64 / n).max(1.0);
            let avg_body = (self.total_len.1 as f64 / n).max(1.0);
            for (qi, q) in qtoks.iter().enumerate() {
                let docs = self.postings_for(q);
                if docs.is_empty() {
                    continue;
                }
                let df = docs.len() as f64;
                idf[qi] = (1.0 + (n - df + 0.5) / (df + 0.5)).ln();
                for (id, tf) in docs.iter() {
                    let Some((id, _)) = self.entries.get_key_value(id.as_str()) else { continue };
                    let (title_len, body_len) = self.lens.get(id).copied().unwrap_or_default();
                    let tf = TITLE_WEIGHT * f64::from(tf.title) / (1.0 - B_TITLE + B_TITLE * f64::from(title_len) / avg_title)
                        + f64::from(tf.body) / (1.0 - B_BODY + B_BODY * f64::from(body_len) / avg_body);
                    let a = acc.entry(id.as_str()).or_default();
                    a.0 += idf[qi] * tf * (K1 + 1.0) / (K1 + tf);
                    a.1 |= 1 << qi;
                }
            }
        }
        let all: u64 = if qtoks.len() >= 64 { u64::MAX } else { (1 << qtoks.len()) - 1 };
        let best = acc.values().map(|a| a.0).fold(0.0, f64::max);

        let mut ranked: Vec<(&str, f64, u64, bool)> = acc
            .into_iter()
            .filter_map(|(id, (bm25, mask))| {
                let (e, nt, nb) = self.entries.get(id)?;
                // 每個 token 都有的才可能每個詞都原樣出現，其他的不用比對原文
                let full = mask == all && literal(nt, nb);
                if !full && bm25 < best * PARTIAL_CUTOFF {
                    return None;
                }
                let mut score = bm25;
                if full {
                    score += FULL_BONUS;
                    if terms.iter().any(|t| nt == t) {
                        score += EXACT_TITLE_BONUS;
                    }
                }
                if e.kind != HitKind::Row {
                    score += 1e-3; // 分數一樣時頁面排在資料列前面
                }
                Some((id, score, mask, full))
            })
            .collect();
        ranked.sort_by(|a, b| {
            b.1.partial_cmp(&a.1).unwrap().then_with(|| self.entries[a.0].0.title.cmp(&self.entries[b.0].0.title)).then_with(|| a.0.cmp(b.0))
        });
        ranked.truncate(limit);

        ranked
            .into_iter()
            .map(|(id, score, mask, _)| {
                let (e, nt, nb) = &self.entries[id];
                // 畫面上要標出來的字：整個詞有原樣出現就標整個詞，不然標命中的 token
                let mut marks: Vec<String> = Vec::new();
                let mut weights: Vec<(String, f64)> = Vec::new();
                for (t, mine) in terms.iter().zip(&of_term) {
                    let whole = nt.contains(t.as_str()) || nb.contains(t.as_str());
                    if whole && !marks.contains(t) {
                        marks.push(t.clone());
                    }
                    for &qi in mine.iter().filter(|&&qi| mask & (1 << qi) != 0) {
                        if !whole && !marks.contains(&qtoks[qi]) {
                            marks.push(qtoks[qi].clone());
                        }
                        if !weights.iter().any(|(w, _)| *w == qtoks[qi]) {
                            weights.push((qtoks[qi].clone(), idf[qi]));
                        }
                    }
                    if mine.is_empty() && whole {
                        weights.push((t.clone(), 1.0));
                    }
                }
                SearchHit { id: e.id.clone(), kind: e.kind, title: e.title.clone(), snippet: snippet(e, &weights), db_id: e.db_id.clone(), score, terms: marks }
            })
            .collect()
    }
}

/// 片段大約多長（字元）。
const PASSAGE_CHARS: usize = 100;
/// 命中的地方前面留多少。
const PASSAGE_LEAD: usize = 20;
/// 每個 token 最多看幾個出現的地方（很長的文件裡常見的詞可能出現上千次）。
const MAX_OCCURRENCES: usize = 256;

fn one_line(chars: &[char], start: usize, end: usize) -> String {
    let mut s: String = chars[start..end].iter().collect::<String>().split_whitespace().collect::<Vec<_>>().join(" ");
    if start > 0 {
        s.insert(0, '…');
    }
    if end < chars.len() {
        s.push('…');
    }
    s
}

/// 開頭的一段。
fn head(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    one_line(&chars, 0, chars.len().min(PASSAGE_CHARS))
}

/// 命中最集中的一段（命中的 token 種類越多、越少見越好），壓成一行。沒有命中就回傳 `None`。
fn passage(text: &str, weights: &[(String, f64)]) -> Option<String> {
    let norm = normalize(text);
    let orig: Vec<char> = text.chars().collect();
    // 正規化可能改變字元數（極少數字元的小寫會變成多個字元），對不上時位置不能用
    if orig.len() != norm.chars().count() {
        return weights.iter().any(|(t, _)| norm.contains(t.as_str())).then(|| head(text));
    }
    // (位元組位置, 哪個 token)
    let mut found: Vec<(usize, usize)> = Vec::new();
    for (ti, (tok, _)) in weights.iter().enumerate() {
        found.extend(norm.match_indices(tok.as_str()).take(MAX_OCCURRENCES).map(|(b, _)| (b, ti)));
    }
    if found.is_empty() {
        return None;
    }
    found.sort_unstable();
    // 位元組位置換成第幾個字元
    let mut at: Vec<(usize, usize)> = Vec::with_capacity(found.len());
    let mut next = 0;
    for (ci, (b, _)) in norm.char_indices().enumerate() {
        while next < found.len() && found[next].0 == b {
            at.push((ci, found[next].1));
            next += 1;
        }
        if next == found.len() {
            break;
        }
    }
    // 滑動視窗：從每個命中的地方開始的一段裡，命中的 token 種類的權重加起來最高的
    let span = PASSAGE_CHARS - PASSAGE_LEAD;
    let mut count = vec![0u32; weights.len()];
    let (mut best, mut best_score, mut score, mut hi) = (at[0].0, f64::MIN, 0.0, 0);
    for lo in 0..at.len() {
        while hi < at.len() && at[hi].0 < at[lo].0 + span {
            let ti = at[hi].1;
            score += if count[ti] == 0 { weights[ti].1.max(0.01) } else { 0.001 };
            count[ti] += 1;
            hi += 1;
        }
        if score > best_score + 1e-9 {
            best_score = score;
            best = at[lo].0;
        }
        let ti = at[lo].1;
        count[ti] -= 1;
        score -= if count[ti] == 0 { weights[ti].1.max(0.01) } else { 0.001 };
    }
    let start = best.saturating_sub(PASSAGE_LEAD);
    Some(one_line(&orig, start, (start + PASSAGE_CHARS).min(orig.len())))
}

/// 搜尋結果底下顯示的片段。資料列先列出命中的欄位（`欄位: 值`），再接正文裡命中的那一段。
fn snippet(e: &Entry, weights: &[(String, f64)]) -> String {
    if e.kind != HitKind::Row {
        return passage(&e.body, weights).unwrap_or_else(|| head(&e.body));
    }
    let mut parts: Vec<String> = e
        .fields
        .iter()
        .filter_map(|(name, value)| Some(format!("{name}: {}", passage(value, weights)?)))
        .collect();
    // 第一行是欄位的文字（見 row_text），正文從第二行開始
    let body = e.body.split_once('\n').map(|(_, b)| b).unwrap_or("");
    if let Some(p) = passage(body, weights) {
        parts.push(p);
    }
    if parts.is_empty() {
        return head(&e.body);
    }
    parts.join(" · ")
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
/// 4：資料列多記每個欄位的名稱和文字（搜尋結果標示是哪個欄位命中）。
const SAVED_VERSION: u32 = 4;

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

/// 資料列要索引的欄位：(名稱, 顯示的文字)。標題是搜尋結果的標題，不算在裡面；算出來的欄位、核取方塊不索引。
fn row_fields(snap: &crate::db::model::DatabaseSnapshot, row: &crate::db::model::RowData) -> Vec<(String, String)> {
    use crate::db::model::{stored_value, PropKind};
    let mut out = Vec::new();
    for p in &snap.props {
        if matches!(p.kind, PropKind::Title | PropKind::Relation | PropKind::Rollup | PropKind::Formula | PropKind::Checkbox) {
            continue;
        }
        let v = stored_value(p, row.values.get(&p.id));
        if !v.is_empty() {
            out.push((p.name.clone(), v.display().replace(['\r', '\n'], " ")));
        }
    }
    out
}

/// 欄位的文字接成一行：正文從第二行開始（待辦、連結的解析靠這個跳過欄位文字）。
fn row_text(fields: &[(String, String)]) -> String {
    fields.iter().map(|(_, v)| v.as_str()).collect::<Vec<_>>().join(" ")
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
                    self.search.index.upsert(Entry { id: n.id.clone(), kind, title: n.title.clone(), body, db_id: None, fields: vec![] });
                }
                NodeKind::Note | NodeKind::Html if tree_dirty => {
                    // 檔案樹改了（例如改名）但正文沒改：沿用索引裡的正文，不用把文件讀出來
                    let (kind, _) = page_text(n.kind, String::new());
                    let body = match self.search.index.get(&n.id) {
                        Some(e) if e.title == n.title && e.kind == kind => continue,
                        Some(e) if e.kind == kind => e.body.clone(),
                        _ => page_text(n.kind, note_body(self.doc(&n.id)?)).1,
                    };
                    self.search.index.upsert(Entry { id: n.id.clone(), kind, title: n.title.clone(), body, db_id: None, fields: vec![] });
                }
                NodeKind::Database => {
                    let unchanged = self.search.index.get(&n.id).is_some_and(|e| e.title == n.title && e.kind == HitKind::Database);
                    if (tree_dirty || dirty.contains(&n.id)) && !unchanged {
                        self.search.index.upsert(Entry { id: n.id.clone(), kind: HitKind::Database, title: n.title.clone(), body: String::new(), db_id: None, fields: vec![] });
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
                            let fields = row_fields(&snap, r);
                            let text = format!("{}\n{}", row_text(&fields), body);
                            self.search.index.upsert(Entry { id: r.id.clone(), kind: HitKind::Row, title: snap.row_title(r), body: text, db_id: Some(n.id.clone()), fields });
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
        let e = |id: &str, title: &str, body: &str| Entry { id: id.into(), kind: HitKind::Note, title: title.into(), body: body.into(), db_id: None, fields: vec![] };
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
        let mut j = idx();
        j.upsert(Entry { id: "d".into(), kind: HitKind::Note, title: "資料庫".into(), body: "".into(), db_id: None, fields: vec![] });
        assert_eq!(ids(j.search("資料庫", 10)), vec!["d", "a"], "標題完全符合排最前面");
    }

    fn note(id: &str, title: &str, body: &str) -> Entry {
        Entry { id: id.into(), kind: HitKind::Note, title: title.into(), body: body.into(), db_id: None, fields: vec![] }
    }

    #[test]
    fn partial_matches_rank_after_full_matches() {
        let i = idx();
        // 沒有一篇兩個詞都有：各自符合一個的都列出來
        let mut both = ids(i.search("牛奶 crdt", 10));
        both.sort();
        assert_eq!(both, vec!["a", "b"]);
        // 兩個詞都有的排在只有一個的前面
        let mut j = idx();
        j.upsert(note("e", "早餐", "牛奶配 CRDT 論文"));
        assert_eq!(ids(j.search("牛奶 crdt", 10))[0], "e");
        assert_eq!(j.search("牛奶 crdt", 10).len(), 3);
    }

    #[test]
    fn a_whole_sentence_finds_the_page_about_it() {
        let mut i = SearchIndex::default();
        i.upsert(note("quote", "A 客戶報價單", "四月給 A 客戶的報價：伺服器三台，總價 45 萬。"));
        i.upsert(note("trip", "員工旅遊", "上個月去了宜蘭，大家玩得很開心。"));
        i.upsert(note("stand", "站立會議", "昨天完成登入頁，今天做設定頁。"));
        for n in 0..20 {
            i.upsert(note(&format!("x{n}"), &format!("日誌 {n}"), "今天沒有什麼特別的事，放在這裡備查。"));
        }
        // 沒有空白的一整句：以前會被當成一個詞，原文沒有這串字就什麼都找不到
        let hits = i.search("上次給客戶的報價放在哪裡", 10);
        assert_eq!(hits[0].id, "quote");
        assert!(hits[0].terms.contains(&"報價".to_string()) && hits[0].terms.contains(&"客戶".to_string()), "{:?}", hits[0].terms);
        assert!(!hits.iter().any(|h| h.id == "stand"), "完全不相關的不會出現");
        assert!(hits.len() < 10, "只沾到常見字的日誌被門檻濾掉：{}", hits.len());
    }

    #[test]
    fn rare_terms_and_short_pages_rank_higher() {
        let mut i = SearchIndex::default();
        i.upsert(note("long", "雜記", &format!("{}預算{}", "其他內容。".repeat(200), "還有很多。".repeat(200))));
        i.upsert(note("short", "筆記", "明年的預算規劃"));
        i.upsert(note("title", "預算", "細節之後補"));
        i.upsert(note("plan", "規劃", "行程規劃"));
        for n in 0..10 {
            i.upsert(note(&format!("x{n}"), "日誌", "今天沒有特別的事"));
        }
        assert_eq!(ids(i.search("預算", 10)), vec!["title", "short", "long"], "標題命中的、比較短的排前面");
        assert_eq!(ids(i.search("預算規劃表", 10))[0], "short", "符合比較多的排前面");
    }

    #[test]
    fn row_snippet_names_the_matching_field() {
        let mut i = SearchIndex::default();
        i.upsert(Entry {
            id: "r".into(),
            kind: HitKind::Row,
            title: "官網改版".into(),
            body: "進行中 王小明\n細節：首頁要換新的橫幅".into(),
            db_id: Some("db".into()),
            fields: vec![("狀態".into(), "進行中".into()), ("負責人".into(), "王小明".into())],
        });
        assert_eq!(i.search("王小明", 5)[0].snippet, "負責人: 王小明");
        assert_eq!(i.search("橫幅", 5)[0].snippet, "細節：首頁要換新的橫幅");
        assert_eq!(i.search("進行中 橫幅", 5)[0].snippet, "狀態: 進行中 · 細節：首頁要換新的橫幅");
        assert_eq!(i.search("官網", 5)[0].snippet, "進行中 王小明 細節：首頁要換新的橫幅", "只有標題命中：從頭顯示");
    }

    #[test]
    fn snippet_picks_the_densest_passage() {
        let mut i = SearchIndex::default();
        let body = format!("開頭提到一次報價。{}這裡才是重點：客戶要求重新報價，下週回覆。{}", "無關的內容。".repeat(40), "結尾。".repeat(40));
        i.upsert(note("n", "紀錄", &body));
        let h = &i.search("客戶 報價", 1)[0];
        assert!(h.snippet.contains("客戶要求重新報價"), "{}", h.snippet);
        assert_eq!(h.terms, vec!["客戶", "報價"]);
    }

    #[test]
    fn punctuation_only_queries_match_literally() {
        let mut i = idx();
        i.upsert(note("p", "符號", "a ++ b"));
        assert_eq!(ids(i.search("++", 10)), vec!["p"]);
    }

    #[test]
    fn update_and_remove() {
        let mut i = idx();
        i.upsert(Entry { id: "a".into(), kind: HitKind::Note, title: "會議記錄".into(), body: "改成別的內容".into(), db_id: None, fields: vec![] });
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
        j.upsert(Entry { id: "x".into(), kind: HitKind::Note, title: "t".into(), body: long, db_id: None, fields: vec![] });
        let s = &j.search("關鍵字", 1)[0].snippet;
        assert!(s.starts_with('…') && s.ends_with('…') && s.contains("關鍵字"));
    }
}
