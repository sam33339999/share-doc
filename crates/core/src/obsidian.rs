//! 匯入 Obsidian vault（或其他沒有 manifest 的 Markdown 資料夾）時，把正文轉成我們的語法：
//!
//! - `![[圖片.png]]`、`![[圖片.png|300]]` → `![圖片.png|300](相對路徑)`（之後由匯入換成 blob）；PDF 變成一般連結
//! - `[[資料夾/筆記]]`、`[[筆記.md]]`、`[[資料夾/筆記#標題|顯示文字]]` → `[[筆記#標題|顯示文字]]`（我們的連結只看標題）
//! - `[文字](筆記.md)`、`[文字](資料夾/筆記%20名稱.md)` → `[[筆記|文字]]`
//! - `![](圖片.png)` 找不到相對路徑時，跟 Obsidian 一樣從 vault 根目錄、再用檔名找
//! - `==螢光筆==` → `<mark>螢光筆</mark>`（同一行成對的才算）
//!
//! 程式碼區塊和行內程式碼裡的不動。認不得的內嵌檔案（影片、Canvas…）照原樣留下，並記一個警告。

use std::collections::{HashMap, HashSet};

use crate::transfer::{dir_of, join, mime_for_path, pct_decode};


/// vault 裡的檔案，用來解析 Obsidian 的連結（不分大小寫）。
pub struct Vault {
    /// 小寫路徑 → 原本的路徑（所有檔案）
    files: HashMap<String, String>,
    /// 小寫檔名 → 有這個檔名的路徑
    by_name: HashMap<String, Vec<String>>,
    db_dirs: HashSet<String>,
}

impl Vault {
    pub fn new<'a>(paths: impl IntoIterator<Item = &'a str>, db_dirs: &HashSet<String>) -> Self {
        let files: HashMap<String, String> = paths.into_iter().map(|p| (p.to_lowercase(), p.to_string())).collect();
        let mut by_name: HashMap<String, Vec<String>> = HashMap::new();
        for (lower, p) in &files {
            by_name.entry(lower.rsplit('/').next().unwrap_or(lower).to_string()).or_default().push(p.clone());
        }
        Vault { files, by_name, db_dirs: db_dirs.clone() }
    }

    /// Obsidian 的解析順序：相對於這篇、從 vault 根目錄、最後是「路徑結尾相同」的檔案裡路徑最短的。
    fn resolve(&self, target: &str, dir: &str) -> Option<&str> {
        let target = target.trim().trim_start_matches('/');
        if target.is_empty() {
            return None;
        }
        for p in [join(dir, target), join("", target)] {
            if let Some(f) = self.files.get(&p.to_lowercase()) {
                return Some(f);
            }
        }
        let want = target.to_lowercase();
        let suffix = format!("/{want}");
        self.by_name
            .get(want.rsplit('/').next().unwrap_or(&want))?
            .iter()
            .filter(|p| {
                let k = p.to_lowercase();
                k == want || k.ends_with(&suffix)
            })
            .map(String::as_str)
            .min_by(|a, b| a.len().cmp(&b.len()).then(a.cmp(b)))
    }

    /// 解析成筆記（沒有副檔名時補上 .md）。資料庫資料夾裡的是資料列，不改（`[[資料庫/列]]` 本來就是我們的語法）。
    fn note(&self, target: &str, dir: &str) -> Option<&str> {
        let t = target.trim();
        let with_md = if t.to_lowercase().ends_with(".md") { t.to_string() } else { format!("{t}.md") };
        let p = self.resolve(&with_md, dir)?;
        if self.db_dirs.contains(dir_of(p)) {
            return None;
        }
        Some(p)
    }
}

/// 筆記的標題：檔名去掉 .md。
fn title_of(path: &str) -> &str {
    let file = path.rsplit('/').next().unwrap_or(path);
    file.strip_suffix(".md").or_else(|| file.strip_suffix(".MD")).unwrap_or(file)
}

/// 從 `from_dir` 到 `to` 的相對路徑。
pub fn relative_path(from_dir: &str, to: &str) -> String {
    let from: Vec<&str> = from_dir.split('/').filter(|s| !s.is_empty()).collect();
    let to_parts: Vec<&str> = to.split('/').collect();
    let common = from.iter().zip(&to_parts).take_while(|(a, b)| a == b).count();
    let mut out: Vec<&str> = vec![".."; from.len() - common];
    out.extend(&to_parts[common..]);
    out.join("/")
}

/// 同 [`relative_path`]，但空白和括號編碼成 %XX，可以直接放進 `](…)`。
pub fn relative_link(from_dir: &str, to: &str) -> String {
    relative_path(from_dir, to).replace('%', "%25").replace(' ', "%20").replace('(', "%28").replace(')', "%29")
}

/// 轉換一篇的正文。`dir` 是這篇所在的資料夾，`path` 用在警告訊息。
pub fn convert(body: &str, dir: &str, path: &str, vault: &Vault, warnings: &mut Vec<String>) -> String {
    map_text(body, &mut |s| convert_text(s, dir, path, vault, warnings))
}

/// 對正文裡「不是程式碼」的部分套用 `f`：``` / ~~~ 區塊和行內程式碼照原樣。`f` 一次拿到一行裡的一段。
pub fn map_text(body: &str, f: &mut dyn FnMut(&str) -> String) -> String {
    let mut out = String::with_capacity(body.len());
    let mut fence: Option<&str> = None;
    for (i, line) in body.split('\n').enumerate() {
        if i > 0 {
            out.push('\n');
        }
        let t = line.trim_start();
        let marker = if t.starts_with("```") { Some("```") } else if t.starts_with("~~~") { Some("~~~") } else { None };
        match (fence, marker) {
            (None, Some(m)) => fence = Some(m),
            (Some(fm), Some(m)) if fm == m => fence = None,
            (Some(_), _) => {}
            (None, None) => {
                map_line(line, f, &mut out);
                continue;
            }
        }
        out.push_str(line);
    }
    out
}

/// 一行：行內程式碼照原樣，其他部分轉換。
fn map_line(line: &str, f: &mut dyn FnMut(&str) -> String, out: &mut String) {
    let mut rest = line;
    while let Some(i) = rest.find('`') {
        let ticks = rest[i..].chars().take_while(|c| *c == '`').count();
        let fence = "`".repeat(ticks);
        let after = &rest[i + ticks..];
        match after.find(&fence) {
            Some(j) => {
                out.push_str(&f(&rest[..i]));
                out.push_str(&rest[i..i + ticks + j + ticks]);
                rest = &after[j + ticks..];
            }
            None => break,
        }
    }
    out.push_str(&f(rest));
}

fn convert_text(s: &str, dir: &str, path: &str, vault: &Vault, warnings: &mut Vec<String>) -> String {
    let s = highlights(s);
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < s.len() {
        let rest = &s[i..];
        // ![[…]] 和 [[…]]
        let embed = rest.starts_with("![[");
        if embed || rest.starts_with("[[") {
            let start = if embed { 3 } else { 2 };
            if let Some(end) = wiki_end(&rest[start..]) {
                let inner = &rest[start..start + end];
                out.push_str(&wiki(inner, embed, dir, path, vault, warnings));
                i += start + end + 2;
                continue;
            }
        }
        // [文字](目標) 和 ![替代文字](目標)
        let image = rest.starts_with("![");
        if image || rest.starts_with('[') {
            let open = if image { 2 } else { 1 };
            if let Some((text, target, len)) = md_link(&rest[open..]) {
                out.push_str(&md(text, target, image, dir, vault));
                i += open + len;
                continue;
            }
        }
        let c = rest.chars().next().unwrap();
        out.push(c);
        i += c.len_utf8();
    }
    out
}

/// `[[` 後面到 `]]` 的長度；中間有 `[`、`]` 就不是連結。
fn wiki_end(s: &str) -> Option<usize> {
    for (i, c) in s.char_indices() {
        match c {
            ']' => return s[i..].starts_with("]]").then_some(i),
            '[' => return None,
            _ => {}
        }
    }
    None
}

/// `文字](目標)` → (文字, 目標, 長度)。文字裡不能有括號，目標裡不能有空白（Obsidian 會寫成 %20）。
pub fn md_link(s: &str) -> Option<(&str, &str, usize)> {
    let close = s.find(']')?;
    let text = &s[..close];
    if text.contains('[') {
        return None;
    }
    let after = s[close + 1..].strip_prefix('(')?;
    let end = after.find(')')?;
    let target = &after[..end];
    if target.is_empty() || target.contains(char::is_whitespace) && !target.starts_with('<') {
        return None;
    }
    Some((text, target, close + 2 + end + 1))
}

fn is_external(t: &str) -> bool {
    t.starts_with('#') || t.starts_with("blob:") || t.starts_with("data:") || t.contains("://") || t.starts_with("mailto:")
}

fn wiki(inner: &str, embed: bool, dir: &str, path: &str, vault: &Vault, warnings: &mut Vec<String>) -> String {
    let keep = || format!("{}[[{inner}]]", if embed { "!" } else { "" });
    // 表格裡的 `\|` 照樣保留
    let (target, sep, opts) = match inner.split_once('|') {
        Some((t, o)) if t.ends_with('\\') => (&t[..t.len() - 1], "\\|", Some(o)),
        Some((t, o)) => (t, "|", Some(o)),
        None => (inner, "|", None),
    };
    let (file, frag) = match target.split_once('#') {
        Some((f, fr)) => (f, Some(fr)),
        None => (target, None),
    };
    if file.trim().is_empty() {
        return keep();
    }
    let lower = file.to_lowercase();
    let has_ext = file.rsplit('/').next().is_some_and(|n| n.contains('.')) && !lower.ends_with(".md");
    if has_ext {
        let Some(found) = vault.resolve(file, dir) else {
            warnings.push(format!("{path}：找不到「{file}」"));
            return keep();
        };
        let name = found.rsplit('/').next().unwrap_or(found);
        let link = relative_link(dir, found);
        return match mime_for_path(found) {
            Some(m) if m.starts_with("image/") && embed => {
                // Obsidian 的大小是 `|300` 或 `|300x200`；我們只有寬度
                let width = opts.and_then(|o| o.split('x').next()).map(str::trim).filter(|w| !w.is_empty() && w.chars().all(|c| c.is_ascii_digit()));
                match width {
                    Some(w) => format!("![{name}{sep}{w}]({link})"),
                    None => format!("![{name}]({link})"),
                }
            }
            Some(_) => format!("[{}]({link})", opts.filter(|o| !embed && !o.trim().is_empty()).unwrap_or(name)),
            None => {
                warnings.push(format!("{path}：不支援的檔案「{file}」，照原樣留下"));
                keep()
            }
        };
    }
    // 筆記：路徑換成標題（我們的連結只看標題）
    if !file.contains('/') && !lower.ends_with(".md") {
        return keep();
    }
    let Some(found) = vault.note(file, dir) else { return keep() };
    let mut s = String::from(if embed { "![[" } else { "[[" });
    s.push_str(title_of(found));
    if let Some(f) = frag {
        s.push('#');
        s.push_str(f);
    }
    if let Some(o) = opts {
        s.push_str(sep);
        s.push_str(o);
    }
    s.push_str("]]");
    s
}

fn md(text: &str, target: &str, image: bool, dir: &str, vault: &Vault) -> String {
    let keep = || format!("{}[{text}]({target})", if image { "!" } else { "" });
    let raw = target.trim_start_matches('<').trim_end_matches('>');
    if is_external(raw) {
        return keep();
    }
    let (file, frag) = match raw.split_once('#') {
        Some((f, fr)) => (f, Some(fr)),
        None => (raw, None),
    };
    let decoded = pct_decode(file);
    if image {
        // 相對路徑就找得到的不用改；找不到時用 Obsidian 的規則找
        if vault.files.contains_key(&join(dir, &decoded).to_lowercase()) {
            return keep();
        }
        return match vault.resolve(&decoded, dir) {
            Some(found) => format!("![{text}]({})", relative_link(dir, found)),
            None => keep(),
        };
    }
    if !decoded.to_lowercase().ends_with(".md") {
        return match vault.resolve(&decoded, dir) {
            Some(found) if mime_for_path(found).is_some() => format!("[{text}]({})", relative_link(dir, found)),
            _ => keep(),
        };
    }
    let Some(found) = vault.note(&decoded, dir) else { return keep() };
    let title = title_of(found);
    let frag = frag.map(|f| format!("#{}", pct_decode(f))).unwrap_or_default();
    if text.trim().is_empty() || text.trim() == title {
        format!("[[{title}{frag}]]")
    } else {
        format!("[[{title}{frag}|{text}]]")
    }
}

/// `==文字==` → `<mark>文字</mark>`。前後不能是空白（跟 Obsidian 一樣），`===` 這種不算。
fn highlights(s: &str) -> String {
    if !s.contains("==") {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len() + 16);
    let mut rest = s;
    while let Some(i) = rest.find("==") {
        let after = &rest[i + 2..];
        let opens = !after.starts_with('=') && !after.starts_with(char::is_whitespace) && !rest[..i].ends_with('=');
        let close = if opens { after.find("==").filter(|j| *j > 0 && !after[..*j].ends_with(char::is_whitespace) && !after[*j + 2..].starts_with('=')) } else { None };
        match close {
            Some(j) => {
                out.push_str(&rest[..i]);
                out.push_str("<mark>");
                out.push_str(&after[..j]);
                out.push_str("</mark>");
                rest = &after[j + 2..];
            }
            None => {
                out.push_str(&rest[..i + 2]);
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vault() -> Vault {
        let db = HashSet::from(["任務".to_string()]);
        Vault::new(["筆記/會議.md", "筆記/子/深層.md", "附件/圖 1.png", "附件/說明.pdf", "首頁.md", "任務/設計.md", "影片.mp4"], &db)
    }

    fn conv(body: &str, dir: &str) -> (String, Vec<String>) {
        let mut w = vec![];
        (convert(body, dir, "x.md", &vault(), &mut w), w)
    }

    #[test]
    fn embeds_become_images() {
        assert_eq!(conv("![[圖 1.png]]", "筆記").0, "![圖 1.png](../附件/圖%201.png)");
        assert_eq!(conv("![[圖 1.png|300]]", "").0, "![圖 1.png|300](附件/圖%201.png)");
        assert_eq!(conv("![[圖 1.png|300x200]]", "").0, "![圖 1.png|300](附件/圖%201.png)");
        assert_eq!(conv("![[說明.pdf]]", "").0, "[說明.pdf](附件/說明.pdf)");
        let (s, w) = conv("![[影片.mp4]]", "");
        assert_eq!(s, "![[影片.mp4]]");
        assert_eq!(w.len(), 1);
        let (s, w) = conv("![[不存在.png]]", "");
        assert_eq!(s, "![[不存在.png]]");
        assert_eq!(w.len(), 1);
    }

    #[test]
    fn note_links_use_titles() {
        assert_eq!(conv("[[筆記/會議]] [[深層.md#標題|看這裡]]", "").0, "[[會議]] [[深層#標題|看這裡]]");
        assert_eq!(conv("![[筆記/會議]]", "").0, "![[會議]]");
        // 只有標題的、資料庫/列、找不到的都不動
        assert_eq!(conv("[[會議]] [[任務/設計]] [[a/b]]", "").0, "[[會議]] [[任務/設計]] [[a/b]]");
        // 表格裡的 \|
        assert_eq!(conv("| [[筆記/會議\\|會]] |", "").0, "| [[會議\\|會]] |");
        assert_eq!(conv("[會議記錄](筆記/%E6%9C%83%E8%AD%B0.md) [首頁](../首頁.md#a%20b)", "筆記").0, "[[會議|會議記錄]] [[首頁#a b]]");
        assert_eq!(conv("[外部](https://x.md)", "").0, "[外部](https://x.md)");
    }

    #[test]
    fn images_resolve_like_obsidian() {
        assert_eq!(conv("![](圖%201.png)", "筆記").0, "![](../附件/圖%201.png)");
        assert_eq!(conv("![](附件/圖%201.png)", "筆記/子").0, "![](../../附件/圖%201.png)");
        assert_eq!(conv("![](../附件/圖%201.png)", "筆記").0, "![](../附件/圖%201.png)");
    }

    #[test]
    fn highlights_and_code() {
        assert_eq!(conv("這是 ==重點== 和 ==另一個==", "").0, "這是 <mark>重點</mark> 和 <mark>另一個</mark>");
        assert_eq!(conv("a == b == c", "").0, "a == b == c");
        assert_eq!(conv("`==x== [[筆記/會議]]` ==y==", "").0, "`==x== [[筆記/會議]]` <mark>y</mark>");
        assert_eq!(conv("```\n==x== ![[圖 1.png]]\n```\n==y==", "").0, "```\n==x== ![[圖 1.png]]\n```\n<mark>y</mark>");
    }
}
