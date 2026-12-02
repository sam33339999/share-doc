//! 匯入 Notion 的匯出（「Markdown & CSV」格式）：先把檔案轉成我們的匯出格式，再交給一般的匯入。
//!
//! Notion 匯出的樣子：
//!
//! ```text
//! 頁面 <32 位 hex>.md                  正文，第一行是 `# 標題`
//! 頁面 <hex>/子頁面 <hex>.md            子頁面放在跟頁面同名的資料夾
//! 頁面 <hex>/image.png                 附件
//! 資料庫 <hex>.csv（和 _all.csv）        所有列和欄位；第一欄是標題
//! 資料庫 <hex>/列 <hex>.md               每一列的正文（開頭是 `# 標題` 和 `欄位: 值`）
//! ```
//!
//! 轉換：
//! - 檔名、資料夾名去掉 ID，用正文的標題；同一層同名的加上編號
//! - CSV 變成資料庫（`_database.yaml` + 每列一個 .md，值放在 frontmatter），欄位型別從值推測：
//!   核取方塊（Yes/No）、數字、日期、網址、關聯（值指向別的資料列）、檔案、單選、多選（`, ` 分隔），其餘是文字
//! - 列的資料夾裡的子頁面放到資料庫旁邊的「資料庫（子頁面）」資料夾（資料庫裡只能有列）
//! - 正文裡指向其他頁面的連結（相對路徑或 notion.so 網址）變成 `[[標題]]`、`[[資料庫/列]]`；附件改成新的相對路徑
//! - `<aside>` 提示框變成引用區塊

use std::collections::{HashMap, HashSet};

use serde_json::{json, Value as J};

use crate::obsidian::{map_text, md_link, relative_link, relative_path};
use crate::transfer::{dir_of, frontmatter, join, new_id, order_keys, pct_decode, sanitize};

const OPTION_COLORS: [&str; 9] = ["gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"];
/// 欄位名稱是這些的，`, ` 分隔的值一定當成多選。
const MULTI_HINTS: [&str; 8] = ["tags", "tag", "labels", "categories", "標籤", "標記", "分類", "類別"];
/// 欄位名稱是這些的，就算每個值都只出現一次也當成單選。
const SELECT_HINTS: [&str; 8] = ["status", "priority", "type", "狀態", "優先", "優先順序", "類型", "種類"];

/// 拆出檔名結尾的 Notion ID：`名稱 1a2b…（32 位）` → (`名稱`, ID)。
fn split_id(stem: &str) -> (&str, Option<&str>) {
    let is_id = |s: &str| s.len() == 32 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    if stem.len() >= 33 {
        let (name, id) = stem.split_at(stem.len() - 32);
        if let Some(name) = name.strip_suffix(' ') {
            if is_id(id) {
                return (name, Some(id));
            }
        }
    }
    if is_id(stem) {
        return ("", Some(stem));
    }
    (stem, None)
}

fn stem_ext(file: &str) -> (&str, &str) {
    match file.rfind('.') {
        Some(i) if i > 0 => (&file[..i], &file[i..]),
        _ => (file, ""),
    }
}

/// 是不是 Notion 的匯出：有檔名帶 ID 的 .md 或 .csv。
pub fn is_notion(paths: &[&str]) -> bool {
    paths.iter().any(|p| {
        let (stem, ext) = stem_ext(p.rsplit('/').next().unwrap_or(p));
        let stem = stem.strip_suffix("_all").unwrap_or(stem);
        (ext == ".md" || ext == ".csv") && split_id(stem).1.is_some()
    })
}

/// 網址或路徑裡的 Notion ID（最後一個 32 位 hex）。
fn id_in(s: &str) -> Option<String> {
    let s = s.split(['?', '#']).next().unwrap_or(s);
    let b = s.as_bytes();
    let hex = |c: u8| c.is_ascii_digit() || (b'a'..=b'f').contains(&c);
    let mut end = b.len();
    while end >= 32 {
        let start = end - 32;
        if b[start..end].iter().all(|c| hex(*c)) && (start == 0 || !hex(b[start - 1])) {
            return Some(s[start..end].to_string());
        }
        end -= 1;
    }
    None
}

// ── CSV ──

fn parse_csv(text: &str) -> Vec<Vec<String>> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut rows = vec![];
    let mut row = vec![];
    let mut cell = String::new();
    let mut quoted = false;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if quoted {
            match c {
                '"' if chars.peek() == Some(&'"') => {
                    chars.next();
                    cell.push('"');
                }
                '"' => quoted = false,
                c => cell.push(c),
            }
            continue;
        }
        match c {
            '"' if cell.is_empty() => quoted = true,
            ',' => row.push(std::mem::take(&mut cell)),
            '\r' if chars.peek() == Some(&'\n') => {}
            '\n' => {
                row.push(std::mem::take(&mut cell));
                rows.push(std::mem::take(&mut row));
            }
            c => cell.push(c),
        }
    }
    if !cell.is_empty() || !row.is_empty() {
        row.push(cell);
        rows.push(row);
    }
    rows
}

// ── 值的解析 ──

fn parse_number(s: &str) -> Option<f64> {
    let mut t = s.trim();
    for p in ["NT$", "US$", "HK$", "R$", "$", "€", "£", "¥", "₩", "₹"] {
        if let Some(r) = t.strip_prefix(p) {
            t = r.trim_start();
            break;
        }
    }
    let t = t.strip_suffix('%').unwrap_or(t).replace(',', "");
    let digits = t.trim_start_matches('-');
    // 0 開頭的整數（電話、郵遞區號）不是數字
    if digits.is_empty() || (digits.len() > 1 && digits.starts_with('0') && !digits.starts_with("0.")) {
        return None;
    }
    if !digits.chars().all(|c| c.is_ascii_digit() || c == '.') {
        return None;
    }
    t.parse().ok().filter(|n: &f64| n.is_finite())
}

fn month_of(name: &str) -> Option<u32> {
    const M: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    let n = name.trim_end_matches('.').to_lowercase();
    if n.len() < 3 {
        return None;
    }
    M.iter().position(|m| n.starts_with(m)).map(|i| i as u32 + 1)
}

/// `10:00 AM`、`下午 3:30`、`15:30` → (時, 分)。
fn parse_time(s: &str) -> Option<(u32, u32)> {
    let mut t = s.trim();
    if t.is_empty() {
        return None;
    }
    let mut pm = None;
    for (p, v) in [("上午", false), ("下午", true), ("凌晨", false), ("晚上", true)] {
        if let Some(r) = t.strip_prefix(p) {
            t = r.trim();
            pm = Some(v);
        }
    }
    let upper = t.to_uppercase();
    if let Some(r) = upper.strip_suffix("AM") {
        t = &t[..r.trim_end().len()];
        pm = Some(false);
    } else if let Some(r) = upper.strip_suffix("PM") {
        t = &t[..r.trim_end().len()];
        pm = Some(true);
    }
    let (h, m) = t.trim().split_once(':')?;
    let (mut h, m): (u32, u32) = (h.trim().parse().ok()?, m.trim().get(..2)?.parse().ok()?);
    match pm {
        Some(true) if h < 12 => h += 12,
        Some(false) if h == 12 => h = 0,
        _ => {}
    }
    (h < 24 && m < 60).then_some((h, m))
}

/// Notion 匯出的日期（依使用者的設定有好幾種寫法）→ `YYYY-MM-DD` 或 `YYYY-MM-DDTHH:MM`。期間只取開始。
fn parse_date(s: &str) -> Option<String> {
    let s = s.split(" → ").next()?.trim();
    let s = match s.find(" (") {
        Some(i) => &s[..i],
        None => s,
    };
    let (y, m, d, rest): (i64, u32, u32, &str) = if let (Some(yi), Some(mi), Some(di)) = (s.find('年'), s.find('月'), s.find('日')) {
        (s[..yi].trim().parse().ok()?, s[yi + 3..mi].trim().parse().ok()?, s[mi + 3..di].trim().parse().ok()?, &s[di + 3..])
    } else if s.starts_with(|c: char| c.is_ascii_alphabetic()) {
        // December 3, 2026 10:00 AM
        let mut it = s.splitn(4, ' ');
        let m = month_of(it.next()?)?;
        let d = it.next()?.trim_end_matches(',').parse().ok()?;
        let y = it.next()?.trim_end_matches(',').parse().ok()?;
        (y, m, d, it.next().unwrap_or(""))
    } else {
        let (date, rest) = s.split_once([' ', 'T']).unwrap_or((s, ""));
        let parts: Vec<&str> = date.split(['/', '-', '.']).collect();
        let [a, b, c] = parts.as_slice() else { return None };
        let n = |x: &str| x.parse::<i64>().ok();
        if a.len() == 4 {
            (n(a)?, n(b)? as u32, n(c)? as u32, rest)
        } else if c.len() == 4 {
            // 月/日/年；第一個大於 12 時是 日/月/年
            let (a, b) = (n(a)? as u32, n(b)? as u32);
            if a > 12 { (n(c)?, b, a, rest) } else { (n(c)?, a, b, rest) }
        } else {
            return None;
        }
    };
    let date = format!("{y:04}-{m:02}-{d:02}");
    crate::db::value::DateValue::parse(&date)?;
    Some(match parse_time(rest) {
        Some((h, mi)) => format!("{date}T{h:02}:{mi:02}"),
        None => date,
    })
}

/// 關聯的值：`列 A (../資料庫%20<id>/列%20A%20<id>.md), 列 B (https://www.notion.so/…)` → [(標題, 連結)]。
/// 整個值都要能拆成這種格式才算。
fn relation_items(s: &str) -> Option<Vec<(String, String)>> {
    let mut out = vec![];
    let mut rest = s.trim();
    while !rest.is_empty() {
        let open = rest.find(" (")?;
        let close = open + 2 + rest[open + 2..].find(')')?;
        let target = &rest[open + 2..close];
        if !(target.ends_with(".md") || target.contains("notion.s") || id_in(target).is_some()) {
            return None;
        }
        out.push((rest[..open].trim().to_string(), target.to_string()));
        rest = rest[close + 1..].trim_start();
        match rest.strip_prefix(',') {
            Some(r) => rest = r.trim_start(),
            None if rest.is_empty() => {}
            None => return None,
        }
    }
    (!out.is_empty()).then_some(out)
}

fn split_list(s: &str) -> Vec<String> {
    s.split(", ").map(str::trim).filter(|x| !x.is_empty()).map(str::to_string).collect()
}

// ── 轉換 ──

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Kind {
    Page,
    Db,
    Row,
}

struct Entity {
    kind: Kind,
    title: String,
    /// 舊的路徑（頁面、列是 .md，資料庫是 .csv）
    path: String,
    /// 列：所屬資料庫的 ID
    db: Option<String>,
}

enum Col {
    Text,
    Number,
    Checkbox,
    Date,
    Url,
    File,
    Select(Vec<String>),
    Multi(Vec<String>),
    /// 目標資料庫的 ID
    Relation(String),
    /// 值是關聯的格式，但指向的列不在匯出裡：只留標題
    RelationTitles,
}

struct RowPlan {
    /// 對應的 .md（舊路徑）
    md: Option<String>,
    title: String,
    record: Option<Vec<String>>,
    /// 名稱用的 key（有 .md 時是 Notion ID）
    key: String,
}

struct Ctx<'a> {
    files: HashMap<String, &'a [u8]>,
    ent: HashMap<String, Entity>,
    /// 舊的資料庫資料夾 → 資料庫 ID
    db_dir: HashMap<String, String>,
    /// 名稱 key → 新名稱
    names: HashMap<String, String>,
    used: HashMap<String, HashSet<String>>,
    dirs: HashMap<String, String>,
}

impl Ctx<'_> {
    fn text(&self, p: &str) -> String {
        self.files.get(p).map(|d| String::from_utf8_lossy(d).into_owned()).unwrap_or_default()
    }

    /// 在新資料夾 `dir` 裡給 `key` 一個不重複的名稱（同一個 key 只決定一次）。
    fn name(&mut self, key: &str, dir: &str, title: &str) -> String {
        if let Some(n) = self.names.get(key) {
            return n.clone();
        }
        let used = self.used.entry(dir.to_string()).or_default();
        let base = sanitize(title);
        let mut n = 1;
        let name = loop {
            let cand = if n == 1 { base.clone() } else { format!("{base} ({n})") };
            if used.insert(cand.to_lowercase()) {
                break cand;
            }
            n += 1;
        };
        self.names.insert(key.to_string(), name.clone());
        name
    }

    /// 舊資料夾 → 新資料夾。
    fn dir(&mut self, old: &str) -> String {
        if old.is_empty() {
            return String::new();
        }
        if let Some(d) = self.dirs.get(old) {
            return d.clone();
        }
        let parent = dir_of(old).to_string();
        let seg = old.rsplit('/').next().unwrap_or(old);
        let (plain, id) = split_id(seg);
        let new = if let Some(db) = self.db_dir.get(&parent).cloned() {
            // 資料列的資料夾（子頁面、附件）：資料庫裡只能有列，放到資料庫旁邊
            let db_parent = self.dir(dir_of(&parent));
            let db_name = self.names.get(&db).cloned().unwrap_or_else(|| sanitize(split_id(parent.rsplit('/').next().unwrap_or("")).0));
            let row = id.and_then(|i| self.names.get(i).cloned()).unwrap_or_else(|| sanitize(plain));
            join(&db_parent, &format!("{db_name}（子頁面）/{row}"))
        } else {
            let p = self.dir(&parent);
            let name = match id.filter(|i| self.ent.get(*i).is_some_and(|e| e.kind != Kind::Row)) {
                Some(i) => {
                    let title = self.ent[i].title.clone();
                    self.name(i, &p, &title)
                }
                None => {
                    let n = if plain.is_empty() { seg } else { plain };
                    self.used.entry(p.clone()).or_default().insert(n.to_lowercase());
                    n.to_string()
                }
            };
            join(&p, &name)
        };
        self.dirs.insert(old.to_string(), new.clone());
        new
    }

    /// 舊的檔案路徑 → 新的路徑（附件；頁面和列另外算）。
    fn file(&mut self, old: &str) -> String {
        let d = self.dir(dir_of(old));
        join(&d, old.rsplit('/').next().unwrap_or(old))
    }

    /// 指向某個 ID 的 `[[ ]]` 目標。
    fn link_target(&self, id: &str) -> Option<String> {
        let e = self.ent.get(id)?;
        let name = self.names.get(id)?;
        match e.kind {
            Kind::Row => Some(format!("{}/{name}", self.names.get(e.db.as_deref()?)?)),
            _ => Some(name.clone()),
        }
    }

    /// 連結目標（相對路徑或 notion.so 網址）指向的 ID。
    fn resolve_id(&self, target: &str, old_dir: &str) -> Option<String> {
        let t = target.trim_start_matches('<').trim_end_matches('>');
        if t.contains("://") {
            if !t.contains("notion.s") {
                return None;
            }
            return id_in(t).filter(|i| self.ent.contains_key(i));
        }
        let path = join(old_dir, &pct_decode(t.split('#').next().unwrap_or(t)));
        let (stem, ext) = stem_ext(path.rsplit('/').next()?);
        if ext != ".md" && ext != ".csv" {
            return None;
        }
        let id = split_id(stem.strip_suffix("_all").unwrap_or(stem)).1?;
        self.ent.contains_key(id).then(|| id.to_string())
    }

    /// 轉換正文：連結、附件路徑、`<aside>`。
    fn body(&mut self, text: &str, old_dir: &str, new_dir: &str) -> String {
        let text = asides(text);
        let mut cache: HashMap<String, Option<String>> = HashMap::new();
        // 先把所有附件的新路徑算好（map_text 的 closure 不能借用 self 可變）
        for line in text.lines() {
            let mut rest = line;
            while let Some(i) = rest.find("](") {
                let after = &rest[i + 2..];
                let end = after.find(')').unwrap_or(after.len());
                let t = &after[..end];
                if !t.contains("://") && !cache.contains_key(t) {
                    let path = join(old_dir, &pct_decode(t.split('#').next().unwrap_or(t)));
                    let v = self.files.contains_key(&path).then(|| relative_link(new_dir, &self.file(&path)));
                    cache.insert(t.to_string(), v);
                }
                rest = &after[end..];
            }
        }
        let this = &*self;
        map_text(&text, &mut |s| {
            let mut out = String::with_capacity(s.len());
            let mut i = 0;
            while i < s.len() {
                let rest = &s[i..];
                let image = rest.starts_with("![");
                if image || rest.starts_with('[') {
                    let open = if image { 2 } else { 1 };
                    if let Some((label, target, len)) = md_link(&rest[open..]) {
                        let wiki = (!image).then(|| this.resolve_id(target, old_dir)).flatten().and_then(|id| this.link_target(&id));
                        match (wiki, cache.get(target).cloned().flatten()) {
                            (Some(w), _) => {
                                let label = pct_decode(label);
                                if label.trim().is_empty() || label.trim() == w || w.ends_with(&format!("/{}", label.trim())) || label.contains(['[', ']', '|']) {
                                    out.push_str(&format!("[[{w}]]"));
                                } else {
                                    out.push_str(&format!("[[{w}|{label}]]"));
                                }
                            }
                            (None, Some(link)) => out.push_str(&format!("{}[{label}]({link})", if image { "!" } else { "" })),
                            (None, None) => out.push_str(&rest[..open + len]),
                        }
                        i += open + len;
                        continue;
                    }
                }
                let c = rest.chars().next().unwrap();
                out.push(c);
                i += c.len_utf8();
            }
            out
        })
    }
}

/// `<aside>` … `</aside>`（Notion 的提示框）→ 引用區塊。
fn asides(text: &str) -> String {
    if !text.contains("<aside>") {
        return text.to_string();
    }
    let mut out = vec![];
    let mut inside = false;
    for line in text.split('\n') {
        let t = line.trim();
        if t == "<aside>" {
            inside = true;
            continue;
        }
        if t == "</aside>" {
            inside = false;
            continue;
        }
        if inside {
            out.push(if t.is_empty() { ">".to_string() } else { format!("> {line}") });
        } else {
            out.push(line.to_string());
        }
    }
    out.join("\n")
}

/// 去掉開頭的 `# 標題`；資料列還要去掉接著的 `欄位: 值`。
fn strip_head(text: &str, headers: &[String]) -> String {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text).replace("\r\n", "\n");
    let mut lines = text.split('\n').peekable();
    if lines.peek().is_some_and(|l| l.starts_with("# ")) {
        lines.next();
    }
    while lines.peek().is_some_and(|l| l.trim().is_empty()) {
        lines.next();
    }
    if !headers.is_empty() {
        let mut skipped = false;
        while let Some(l) = lines.peek() {
            let is_prop = l.split_once(':').is_some_and(|(k, _)| headers.iter().any(|h| h == k.trim()));
            if !is_prop {
                break;
            }
            skipped = true;
            lines.next();
        }
        if skipped {
            while lines.peek().is_some_and(|l| l.trim().is_empty()) {
                lines.next();
            }
        }
    }
    lines.collect::<Vec<_>>().join("\n").trim_end().to_string()
}

fn heading(text: &str) -> Option<String> {
    let first = text.strip_prefix('\u{feff}').unwrap_or(text).lines().next()?;
    first.strip_prefix("# ").map(|t| t.trim().to_string()).filter(|t| !t.is_empty())
}

/// 把 Notion 的匯出轉成我們的匯出格式（沒有 manifest；交給 plan_import 的一般匯入）。
pub fn convert(input: &[(String, &[u8])], warnings: &mut Vec<String>) -> Vec<(String, Vec<u8>)> {
    let mut ctx = Ctx {
        files: input.iter().map(|(p, d)| (p.clone(), *d)).collect(),
        ent: HashMap::new(),
        db_dir: HashMap::new(),
        names: HashMap::new(),
        used: HashMap::new(),
        dirs: HashMap::new(),
    };
    let mut paths: Vec<&str> = input.iter().map(|(p, _)| p.as_str()).collect();
    paths.sort();

    // 1. 資料庫（同一個資料庫有 _all.csv 時用它：那是所有的列，另一個只是目前的檢視）
    let mut csv_of: HashMap<String, String> = HashMap::new();
    for p in &paths {
        let file = p.rsplit('/').next().unwrap_or(p);
        let (stem, ext) = stem_ext(file);
        if ext != ".csv" {
            continue;
        }
        let all = stem.ends_with("_all");
        let (name, Some(id)) = split_id(stem.strip_suffix("_all").unwrap_or(stem)) else { continue };
        if all || !csv_of.contains_key(id) {
            csv_of.insert(id.to_string(), p.to_string());
        }
        let dir = join(dir_of(p), stem.strip_suffix("_all").unwrap_or(stem));
        ctx.db_dir.insert(dir, id.to_string());
        ctx.ent.insert(id.to_string(), Entity { kind: Kind::Db, title: name.to_string(), path: p.to_string(), db: None });
    }
    // 2. 頁面和資料列
    for p in &paths {
        let (stem, ext) = stem_ext(p.rsplit('/').next().unwrap_or(p));
        if ext != ".md" {
            continue;
        }
        let (name, id) = split_id(stem);
        let Some(id) = id else { continue };
        let title = heading(&ctx.text(p)).unwrap_or_else(|| name.to_string());
        let db = ctx.db_dir.get(dir_of(p)).cloned();
        let kind = if db.is_some() { Kind::Row } else { Kind::Page };
        ctx.ent.insert(id.to_string(), Entity { kind, title, path: p.to_string(), db });
    }

    // 3. 每個資料庫：CSV 的列對應到 .md（依標題，同名的依順序）
    let mut dbs: Vec<(String, String)> = csv_of.into_iter().collect();
    dbs.sort_by(|a, b| a.1.cmp(&b.1));
    let mut plans: HashMap<String, (Vec<String>, Vec<RowPlan>)> = HashMap::new();
    for (db, csv) in &dbs {
        let mut table = parse_csv(&ctx.text(csv));
        let headers = if table.is_empty() { vec![] } else { table.remove(0) };
        let mut mds: Vec<(String, String)> = ctx
            .ent
            .iter()
            .filter(|(_, e)| e.db.as_deref() == Some(db.as_str()))
            .map(|(id, e)| (e.path.clone(), id.clone()))
            .collect();
        mds.sort();
        let mut taken = HashSet::new();
        let mut rows = vec![];
        for rec in table {
            if rec.iter().all(|c| c.trim().is_empty()) {
                continue;
            }
            let title = rec.first().cloned().unwrap_or_default();
            let want = title.trim().to_lowercase();
            let md = mds.iter().find(|(_, id)| !taken.contains(id) && ctx.ent[id].title.trim().to_lowercase() == want).map(|(p, id)| (p.clone(), id.clone()));
            let key = match &md {
                Some((_, id)) => {
                    taken.insert(id.clone());
                    id.clone()
                }
                None => format!("{db}#{}", rows.len()),
            };
            rows.push(RowPlan { md: md.map(|(p, _)| p), title, record: Some(rec), key });
        }
        for (p, id) in &mds {
            if !taken.contains(id) {
                rows.push(RowPlan { md: Some(p.clone()), title: ctx.ent[id].title.clone(), record: None, key: id.clone() });
            }
        }
        // 標題用 CSV 的（.md 的檔名可能被截斷）
        for r in &rows {
            if let Some(e) = ctx.ent.get_mut(&r.key) {
                e.title = r.title.clone();
            }
        }
        plans.insert(db.clone(), (headers, rows));
    }

    // 4. 決定名稱：資料庫、資料列、頁面，各自依舊路徑的順序，讓結果固定
    //    （列要在頁面之前：列的資料夾裡的子頁面要用列的名稱）
    let mut ents: Vec<(String, String, Kind)> = ctx.ent.iter().map(|(id, e)| (e.path.clone(), id.clone(), e.kind)).collect();
    ents.sort();
    for (path, id, _) in ents.iter().filter(|e| e.2 == Kind::Db) {
        let d = ctx.dir(dir_of(path));
        let title = ctx.ent[id].title.clone();
        ctx.name(id, &d, &title);
    }
    for (db, _) in &dbs {
        let old_dir = ctx.db_dir.iter().find(|(_, v)| *v == db).map(|(k, _)| k.clone()).unwrap_or_default();
        let new_dir = ctx.dir(&old_dir);
        let (_, rows) = &plans[db];
        let keys: Vec<(String, String)> = rows.iter().map(|r| (r.key.clone(), r.title.clone())).collect();
        for (key, title) in keys {
            ctx.name(&key, &new_dir, &title);
        }
    }
    for (path, id, _) in ents.iter().filter(|e| e.2 == Kind::Page) {
        let d = ctx.dir(dir_of(path));
        let title = ctx.ent[id].title.clone();
        ctx.name(id, &d, &title);
    }

    let mut out: Vec<(String, Vec<u8>)> = vec![];
    let mut written: HashSet<String> = HashSet::new();

    // 5. 頁面
    for (path, id, kind) in &ents {
        if *kind != Kind::Page {
            continue;
        }
        let d = ctx.dir(dir_of(path));
        let new = join(&d, &format!("{}.md", ctx.names[id]));
        let body = strip_head(&ctx.text(path), &[]);
        let body = ctx.body(&body, dir_of(path), &d);
        written.insert(path.clone());
        out.push((new, body.into_bytes()));
    }

    // 6. 資料庫
    for (db, csv) in &dbs {
        let old_dir = ctx.db_dir.iter().find(|(_, v)| *v == db).map(|(k, _)| k.clone()).unwrap_or_default();
        let new_dir = ctx.dir(&old_dir);
        let (headers, rows) = plans.remove(db).unwrap();
        let csv_dir = dir_of(csv).to_string();
        let ncol = headers.len();
        let col = |i: usize| -> Vec<String> { rows.iter().filter_map(|r| r.record.as_ref()).map(|rec| rec.get(i).cloned().unwrap_or_default()).filter(|v| !v.trim().is_empty()).collect() };
        // 欄位名稱不能重複
        let mut seen = HashSet::new();
        let names: Vec<String> = headers
            .iter()
            .enumerate()
            .map(|(i, h)| {
                let h = if h.trim().is_empty() { format!("欄位 {}", i + 1) } else { h.trim().to_string() };
                let mut n = 1;
                loop {
                    let c = if n == 1 { h.clone() } else { format!("{h} ({n})") };
                    if seen.insert(c.to_lowercase()) {
                        break c;
                    }
                    n += 1;
                }
            })
            .collect();
        let cols: Vec<Col> = (0..ncol).map(|i| if i == 0 { Col::Text } else { infer(&names[i], &col(i), &csv_dir, &ctx) }).collect();

        let keys = order_keys(ncol.max(1));
        let mut props = vec![json!({ "id": "title", "name": names.first().cloned().unwrap_or_else(|| "名稱".into()), "type": "title", "order": keys[0] })];
        for i in 1..ncol {
            let (ty, extra) = match &cols[i] {
                Col::Text | Col::RelationTitles => ("text", json!({})),
                Col::Number => ("number", json!({})),
                Col::Checkbox => ("checkbox", json!({})),
                Col::Date => ("date", json!({})),
                Col::Url => ("url", json!({})),
                Col::File => ("file", json!({})),
                Col::Select(o) | Col::Multi(o) => (
                    if matches!(cols[i], Col::Select(_)) { "select" } else { "multi_select" },
                    json!({ "options": o.iter().enumerate().map(|(k, n)| json!({ "id": new_id(), "name": n, "color": OPTION_COLORS[k % OPTION_COLORS.len()] })).collect::<Vec<_>>() }),
                ),
                Col::Relation(target) => {
                    let t_old = ctx.db_dir.iter().find(|(_, v)| *v == target).map(|(k, _)| k.clone()).unwrap_or_default();
                    ("relation", json!({ "target": ctx.dir(&t_old) }))
                }
            };
            let mut p = json!({ "id": format!("p{i}"), "name": names[i], "type": ty, "order": keys[i] });
            p.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            props.push(p);
        }

        let mut row_order = vec![];
        for r in &rows {
            let name = ctx.names[&r.key].clone();
            let file = format!("{name}.md");
            row_order.push(J::String(file.clone()));
            let mut fm: Vec<(String, J)> = vec![];
            if let Some(rec) = &r.record {
                for i in 1..ncol {
                    let raw = rec.get(i).map(|s| s.trim()).unwrap_or("");
                    if raw.is_empty() {
                        continue;
                    }
                    let v = match &cols[i] {
                        Col::Text | Col::Url => J::String(raw.to_string()),
                        Col::Number => parse_number(raw).map(|n| json!(n)).unwrap_or(J::Null),
                        Col::Checkbox => J::Bool(raw.eq_ignore_ascii_case("yes")),
                        Col::Date => parse_date(raw).map(J::String).unwrap_or(J::Null),
                        Col::Select(_) => J::String(raw.to_string()),
                        Col::Multi(_) => J::Array(split_list(raw).into_iter().map(J::String).collect()),
                        Col::Relation(target) => {
                            let items = relation_items(raw).unwrap_or_default();
                            let mut v = vec![];
                            for (title, link) in items {
                                match ctx.resolve_id(&link, &csv_dir).filter(|id| ctx.ent[id].db.as_deref() == Some(target.as_str())) {
                                    Some(id) => v.push(J::String(format!("[[{}]]", ctx.names[&id]))),
                                    None => warnings.push(format!("{csv}：找不到關聯的「{title}」")),
                                }
                            }
                            J::Array(v)
                        }
                        Col::RelationTitles => J::String(relation_items(raw).unwrap_or_default().into_iter().map(|(t, _)| t).collect::<Vec<_>>().join(", ")),
                        Col::File => {
                            let found: Vec<String> = split_list(raw).into_iter().filter_map(|it| attachment(&it, &csv_dir, &ctx)).collect();
                            J::Array(
                                found
                                    .into_iter()
                                    .map(|p| {
                                        let new = ctx.file(&p);
                                        json!({ "path": relative_path(&new_dir, &new), "name": p.rsplit('/').next().unwrap_or(&p) })
                                    })
                                    .collect(),
                            )
                        }
                    };
                    if v.is_null() || v.as_array().is_some_and(|a| a.is_empty()) || v == J::Bool(false) {
                        continue;
                    }
                    fm.push((names[i].clone(), v));
                }
            }
            let body = match &r.md {
                Some(p) => {
                    written.insert(p.clone());
                    let stripped = strip_head(&ctx.text(p), &headers);
                    ctx.body(&stripped, dir_of(p), &new_dir)
                }
                None => String::new(),
            };
            let mut text = frontmatter(&fm);
            text.push_str(&body);
            out.push((join(&new_dir, &file), text.into_bytes()));
        }
        let views = json!([{ "id": "default", "name": "表格", "type": "table", "order": "a0", "filters": [], "filterMode": "and", "sorts": [], "groupBy": null, "hidden": [], "widths": {} }]);
        let schema = json!({ "version": 1, "props": props, "views": views, "rowOrder": row_order });
        out.push((join(&new_dir, "_database.yaml"), serde_json::to_vec_pretty(&schema).unwrap()));
        written.insert(csv.clone());
    }

    // 7. 其他檔案（附件、沒有 ID 的檔案）照原檔名放到新的資料夾
    for (p, d) in input {
        let (stem, ext) = stem_ext(p.rsplit('/').next().unwrap_or(p));
        if written.contains(p) || (ext == ".csv" && split_id(stem.strip_suffix("_all").unwrap_or(stem)).1.is_some()) {
            continue;
        }
        let new = ctx.file(p);
        let data = if ext == ".md" {
            let body = ctx.body(&String::from_utf8_lossy(d), dir_of(p), dir_of(&new));
            body.into_bytes()
        } else {
            d.to_vec()
        };
        out.push((new, data));
    }
    out
}

/// 檔案欄位的一個值（相對於 CSV 的路徑）→ 匯出裡的檔案。
fn attachment(item: &str, csv_dir: &str, ctx: &Ctx) -> Option<String> {
    let d = pct_decode(item);
    [join(csv_dir, &d), join("", &d)].into_iter().find(|p| ctx.files.contains_key(p) && !p.ends_with(".md") && !p.ends_with(".csv"))
}

/// 從一欄的值推測欄位型別。
fn infer(name: &str, values: &[String], csv_dir: &str, ctx: &Ctx) -> Col {
    if values.is_empty() {
        return Col::Text;
    }
    let all = |f: &dyn Fn(&str) -> bool| values.iter().all(|v| f(v.trim()));
    if all(&|v| relation_items(v).is_some()) {
        let target = values
            .iter()
            .flat_map(|v| relation_items(v).unwrap_or_default())
            .find_map(|(_, link)| ctx.resolve_id(&link, csv_dir).and_then(|id| ctx.ent[&id].db.clone()));
        return match target {
            Some(t) => Col::Relation(t),
            None => Col::RelationTitles,
        };
    }
    if all(&|v| v == "Yes" || v == "No") {
        return Col::Checkbox;
    }
    if all(&|v| parse_number(v).is_some()) {
        return Col::Number;
    }
    if all(&|v| parse_date(v).is_some()) {
        return Col::Date;
    }
    if all(&|v| (v.starts_with("http://") || v.starts_with("https://")) && !v.contains(char::is_whitespace)) {
        return Col::Url;
    }
    if all(&|v| split_list(v).iter().all(|it| attachment(it, csv_dir, ctx).is_some())) {
        return Col::File;
    }
    let lower = name.to_lowercase();
    let short = |s: &str| s.chars().count() <= 60 && !s.contains('\n');
    let mut opts: Vec<String> = vec![];
    let mut count: HashMap<String, usize> = HashMap::new();
    for v in values {
        for it in split_list(v) {
            if !count.contains_key(&it) {
                opts.push(it.clone());
            }
            *count.entry(it).or_default() += 1;
        }
    }
    let repeats = count.values().any(|c| *c > 1);
    let all_short = opts.iter().all(|o| short(o));
    if values.iter().any(|v| v.contains(", ")) {
        if all_short && opts.len() <= 100 && (repeats || MULTI_HINTS.contains(&lower.as_str())) {
            return Col::Multi(opts);
        }
        return Col::Text;
    }
    if MULTI_HINTS.contains(&lower.as_str()) && all_short && opts.len() <= 100 {
        return Col::Multi(opts);
    }
    if all_short && opts.len() <= 50 && (opts.len() < values.len() || SELECT_HINTS.iter().any(|h| lower.contains(h))) {
        return Col::Select(opts);
    }
    Col::Text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids() {
        let id = "0123456789abcdef0123456789abcdef";
        assert_eq!(split_id(&format!("會議 {id}")), ("會議", Some(id)));
        assert_eq!(split_id("會議"), ("會議", None));
        assert_eq!(id_in(&format!("https://www.notion.so/ws/Page-{id}?pvs=21")).as_deref(), Some(id));
    }

    #[test]
    fn csv() {
        assert_eq!(parse_csv("\u{feff}a,b\r\n\"x, \"\"y\"\"\",\"多\n行\"\n"), vec![vec!["a", "b"], vec!["x, \"y\"", "多\n行"]]);
    }

    #[test]
    fn values() {
        assert_eq!(parse_number("$1,234.5"), Some(1234.5));
        assert_eq!(parse_number("50%"), Some(50.0));
        assert_eq!(parse_number("0912345678"), None);
        assert_eq!(parse_number("12a"), None);
        assert_eq!(parse_date("December 3, 2026").as_deref(), Some("2026-12-03"));
        assert_eq!(parse_date("Dec 3, 2026 1:05 PM").as_deref(), Some("2026-12-03T13:05"));
        assert_eq!(parse_date("December 3, 2026 → December 5, 2026").as_deref(), Some("2026-12-03"));
        assert_eq!(parse_date("2026/12/03 10:00 (GMT+8)").as_deref(), Some("2026-12-03T10:00"));
        assert_eq!(parse_date("12/03/2026").as_deref(), Some("2026-12-03"));
        assert_eq!(parse_date("25/12/2026").as_deref(), Some("2026-12-25"));
        assert_eq!(parse_date("2026年12月3日 下午 3:30").as_deref(), Some("2026-12-03T15:30"));
        assert_eq!(parse_date("hello"), None);
        assert_eq!(parse_date("February 30, 2026"), None);
        let r = relation_items("A, B (../DB%20x/A,%20B%200123456789abcdef0123456789abcdef.md), C (https://www.notion.so/C-0123456789abcdef0123456789abcdee)").unwrap();
        assert_eq!(r.iter().map(|x| x.0.as_str()).collect::<Vec<_>>(), ["A, B", "C"]);
        assert!(relation_items("一般的文字 (括號)").is_none());
    }

    #[test]
    fn head_and_asides() {
        let h = vec!["Name".to_string(), "Status".to_string()];
        assert_eq!(strip_head("# 標題\n\nStatus: Done\n\n正文\n", &h), "正文");
        assert_eq!(strip_head("# 標題\n\n正文: 不是欄位\n", &h), "正文: 不是欄位");
        assert_eq!(asides("前\n<aside>\n💡 提示\n\n第二行\n</aside>\n後"), "前\n> 💡 提示\n>\n> 第二行\n後");
    }
}
