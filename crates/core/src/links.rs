//! 反向連結：從正文找出 `[[標題]]`、`[[標題|顯示文字]]`，回答「誰連到這篇」。
//!
//! 規則和 UI 一致（`packages/editor` 的 WIKILINK、`packages/model` 的 findByTitle）：
//! - 標題比對不分大小寫、去掉前後空白
//! - `[[` 和 `]]` 之間不能有 `[`、`]` 或換行；第一個 `|` 之前是標題
//! - `#` 後面是片段（`[[筆記#t=2.5]]`）：同時算連到「筆記」和完整的「筆記#t=2.5」
//!   （標題本身有 `#` 的筆記，例如「C#」，照樣找得到）
//! - ``` / ~~~ 程式碼區塊裡的不算
//!
//! 解析結果在搜尋索引更新時一起快取（見 search.rs），查詢只是掃一遍快取。

use std::collections::HashMap;

use serde::Serialize;

use crate::search::HitKind;

/// 一個連結：正規化後的目標標題，以及它所在的那一行（當作摘要）。
#[derive(Debug, Clone, PartialEq)]
pub struct WikiLink {
    pub target: String,
    pub line: String,
}

/// 標題正規化（跟 UI 的 `title.trim().toLocaleLowerCase()` 一樣）。
pub fn normalize_title(s: &str) -> String {
    s.trim().to_lowercase()
}

/// 找出正文裡所有的 `[[ ]]` 連結。
pub fn wikilinks(body: &str) -> Vec<WikiLink> {
    let mut out = Vec::new();
    let mut fence: Option<&str> = None;
    for line in body.lines() {
        let t = line.trim_start();
        let marker = if t.starts_with("```") { Some("```") } else if t.starts_with("~~~") { Some("~~~") } else { None };
        match (fence, marker) {
            (None, Some(m)) => {
                fence = Some(m);
                continue;
            }
            (Some(f), Some(m)) if f == m => {
                fence = None;
                continue;
            }
            (Some(_), _) => continue,
            _ => {}
        }
        let mut rest = line;
        while let Some(start) = rest.find("[[") {
            let after = &rest[start + 2..];
            // 往後找 ]]，中間遇到 [ 或 ] 就不是連結（從下一個 [[ 再找）
            let mut end = None;
            for (i, c) in after.char_indices() {
                if c == ']' {
                    if after[i..].starts_with("]]") {
                        end = Some(i);
                    }
                    break;
                }
                if c == '[' {
                    break;
                }
            }
            match end {
                Some(e) => {
                    let inner = &after[..e];
                    let raw = inner.split('|').next().unwrap_or("");
                    // 表格裡 `|` 要寫成 `\|`（`[[標題\|顯示文字]]`、`![[頁面\|400]]`）：跳脫用的 `\` 不算標題
                    let raw = if inner.contains('|') { raw.strip_suffix('\\').unwrap_or(raw) } else { raw };
                    let target = normalize_title(raw);
                    if !target.is_empty() && !inner.starts_with('|') {
                        if let Some((path, _)) = raw.split_once('#') {
                            let path = normalize_title(path);
                            if !path.is_empty() && path != target {
                                out.push(WikiLink { target: path, line: snippet(line) });
                            }
                        }
                        out.push(WikiLink { target, line: snippet(line) });
                    }
                    rest = &after[e + 2..];
                }
                None => rest = &rest[start + 1..],
            }
        }
    }
    out
}

const SNIPPET_CHARS: usize = 120;

fn snippet(line: &str) -> String {
    let t = line.trim();
    if t.chars().count() <= SNIPPET_CHARS {
        t.to_string()
    } else {
        let mut s: String = t.chars().take(SNIPPET_CHARS).collect();
        s.push('…');
        s
    }
}

/// 一筆反向連結：哪一篇（筆記或資料列）連到目標，以及出現連結的那幾行。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Backlink {
    /// 筆記是節點 ID；資料列是 rowId。
    pub id: String,
    pub kind: HitKind,
    pub title: String,
    /// 資料列所屬的資料庫。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub db_id: Option<String>,
    /// 出現連結的行（最多 3 行）。
    pub lines: Vec<String>,
}

pub(crate) const MAX_LINES: usize = 3;

/// 把每篇的連結依目標分組（search.rs 在 upsert 時呼叫，結果存起來）。
pub(crate) fn group_by_target(links: Vec<WikiLink>) -> HashMap<String, Vec<String>> {
    let mut by: HashMap<String, Vec<String>> = HashMap::new();
    for l in links {
        let lines = by.entry(l.target).or_default();
        if lines.len() < MAX_LINES && !lines.contains(&l.line) {
            lines.push(l.line);
        }
    }
    by
}

impl crate::Workspace {
    /// 正文裡有 `[[title]]` 的筆記和資料列。垃圾桶裡的（含祖先在垃圾桶的）不算，依標題排序。
    ///
    /// 只用標題比對；有好幾篇同名時，連結實際指向哪一篇由 UI 判斷（跟點連結時一樣，取最早建立的）。
    pub fn backlinks(&mut self, title: &str) -> crate::Result<Vec<Backlink>> {
        let want = normalize_title(title);
        if want.is_empty() {
            return Ok(Vec::new());
        }
        self.refresh_index()?;
        let trashed = self.trash_checker()?;
        let mut out: Vec<Backlink> = self
            .search
            .index
            .linking_to(&want)
            .filter(|(e, _)| !trashed(e.db_id.as_deref().unwrap_or(&e.id)))
            .map(|(e, lines)| Backlink { id: e.id.clone(), kind: e.kind, title: e.title.clone(), db_id: e.db_id.clone(), lines: lines.to_vec() })
            .collect();
        out.sort_by(|a, b| a.title.cmp(&b.title).then_with(|| a.id.cmp(&b.id)));
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn targets(body: &str) -> Vec<String> {
        wikilinks(body).into_iter().map(|l| l.target).collect()
    }

    #[test]
    fn basic_and_alias() {
        assert_eq!(targets("看 [[目標筆記]] 和 [[Other Page|別名]]"), vec!["目標筆記", "other page"]);
        assert_eq!(targets("[[ 前後空白 ]]"), vec!["前後空白"]);
    }

    #[test]
    fn rejects_malformed() {
        assert!(targets("[[]] [[|x]] [[a\nb]] [[未關閉").is_empty());
        assert!(targets("[[有[括號]]").is_empty());
        // 前面壞掉的不影響後面的
        assert_eq!(targets("[[壞 [[好的]]"), vec!["好的"]);
    }

    #[test]
    fn fragment_counts_for_path_and_full_target() {
        assert_eq!(targets("[[筆記#t=2.5]] [[C#]] [[#t=1]]"), vec!["筆記", "筆記#t=2.5", "c", "c#", "#t=1"]);
        assert_eq!(targets("[[任務/寫報告#frame=3|看這裡]]"), vec!["任務/寫報告", "任務/寫報告#frame=3"]);
    }

    #[test]
    fn escaped_pipe_in_tables() {
        // 表格裡 `|` 要寫成 `\|`：跳脫用的 `\` 不算標題
        assert_eq!(targets(r"| [[目標\|別名]] | ![[儀表板\|400]] |"), vec!["目標", "儀表板"]);
        // 沒有 `|` 時，結尾的 `\` 照樣是標題的一部分
        assert_eq!(targets(r"[[路徑\]]"), vec![r"路徑\"]);
    }

    #[test]
    fn skips_code_fences() {
        let body = "[[外面]]\n```\n[[程式碼裡]]\n```\n~~~js\n[[也不算]]\n~~~\n[[後面]]";
        assert_eq!(targets(body), vec!["外面", "後面"]);
    }

    #[test]
    fn snippet_is_the_line() {
        let l = wikilinks("第一行\n  請看 [[目標]] 的說明  \n第三行");
        assert_eq!(l[0].line, "請看 [[目標]] 的說明");
        let long = format!("[[t]] {}", "字".repeat(200));
        assert!(wikilinks(&long)[0].line.ends_with('…'));
    }

    #[test]
    fn grouping_dedups_and_caps_lines() {
        let g = group_by_target(wikilinks("[[a]]\n[[a]]\n[[A]] 2\n[[a]] 3\n[[a]] 4\n[[b]]"));
        assert_eq!(g["a"], vec!["[[a]]", "[[A]] 2", "[[a]] 3"]);
        assert_eq!(g["b"], vec!["[[b]]"]);
    }
}
