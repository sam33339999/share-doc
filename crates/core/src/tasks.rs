//! 正文裡沒完成的待辦（`- [ ] 事情`），給「我的任務」頁彙整。
//!
//! 規則跟 UI 一致（`packages/model/src/tasks.ts` 的 TASK_LINE）：
//! - 清單項目（`-`、`*`、`+`、`1.`、`1)`）後面接 `[ ]` 和空白；`[x]`、`[X]` 是完成的，不列出
//! - ``` / ~~~ 程式碼區塊裡的不算
//! - 資料列的索引內文第一行是欄位的文字（search.rs 的 row_text），不算
//!
//! 解析結果在搜尋索引更新時一起快取（見 search.rs），查詢只是掃一遍快取。

use serde::Serialize;

use crate::search::HitKind;

/// 一行是沒完成的待辦的話，回傳內容（去掉 `- [ ] `）。
pub fn open_task(line: &str) -> Option<&str> {
    let t = line.trim_start();
    let rest = if let Some(r) = t.strip_prefix(['-', '*', '+']) {
        r
    } else {
        let digits = t.find(|c: char| !c.is_ascii_digit()).unwrap_or(t.len());
        if digits == 0 {
            return None;
        }
        t[digits..].strip_prefix(['.', ')'])?
    };
    let after_marker = rest.trim_start();
    if after_marker.len() == rest.len() {
        return None; // 清單符號後面要有空白
    }
    let body = after_marker.strip_prefix("[ ]")?;
    if !body.starts_with([' ', '\t']) {
        return None;
    }
    let text = body.trim();
    (!text.is_empty()).then_some(text)
}

/// 正文裡沒完成的待辦（整行原文）。`skip_first`：資料列的第一行是欄位文字。
pub fn open_task_lines(body: &str, skip_first: bool) -> Vec<String> {
    let mut out = Vec::new();
    let mut fence: Option<&str> = None;
    for line in body.lines().skip(usize::from(skip_first)) {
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
        if open_task(line).is_some() {
            out.push(line.to_string());
        }
    }
    out
}

/// 一則沒完成的待辦。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct OpenTask {
    /// 筆記是節點 ID；資料列是 rowId。
    pub id: String,
    pub kind: HitKind,
    /// 筆記或資料列的標題。
    pub title: String,
    /// 資料列所屬的資料庫。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub db_id: Option<String>,
    /// 整行原文（打勾時用它找回那一行）。
    pub line: String,
    /// 內容（去掉 `- [ ] `）。
    pub text: String,
}

impl crate::Workspace {
    /// 所有筆記和資料列正文裡沒完成的待辦，依頁面標題排序、同一頁照正文的順序，最多 `limit` 則。垃圾桶裡的不算。
    pub fn open_tasks(&mut self, limit: usize) -> crate::Result<Vec<OpenTask>> {
        self.refresh_index()?;
        let trashed = self.trash_checker()?;
        let mut pages: Vec<(&crate::search::Entry, &[String])> = self
            .search
            .index
            .with_tasks()
            .filter(|(e, _)| !trashed(e.db_id.as_deref().unwrap_or(&e.id)))
            .collect();
        pages.sort_by(|a, b| a.0.title.cmp(&b.0.title).then_with(|| a.0.id.cmp(&b.0.id)));
        Ok(pages
            .into_iter()
            .flat_map(|(e, lines)| {
                lines.iter().map(move |l| OpenTask {
                    id: e.id.clone(),
                    kind: e.kind,
                    title: e.title.clone(),
                    db_id: e.db_id.clone(),
                    text: open_task(l).unwrap_or_default().to_string(),
                    line: l.clone(),
                })
            })
            .take(limit)
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognises_open_tasks() {
        assert_eq!(open_task("- [ ] 寫報告 @小明"), Some("寫報告 @小明"));
        assert_eq!(open_task("  * [ ] 縮排"), Some("縮排"));
        assert_eq!(open_task("12. [ ] 編號"), Some("編號"));
        assert_eq!(open_task("1) [ ] 括號"), Some("括號"));
        assert_eq!(open_task("- [x] 做完了"), None);
        assert_eq!(open_task("- [X] 做完了"), None);
        assert_eq!(open_task("-[ ] 沒有空白"), None);
        assert_eq!(open_task("- [ ]沒有空白"), None);
        assert_eq!(open_task("- [ ] "), None);
        assert_eq!(open_task("[ ] 不是清單"), None);
        assert_eq!(open_task("a. [ ] 不是編號"), None);
    }

    #[test]
    fn skips_fences_and_row_fields() {
        let body = "欄位 - [ ] 不算\n- [ ] 一\n```\n- [ ] 程式碼\n```\n- [x] 完成\n~~~\n- [ ] 也不算\n~~~\n1. [ ] 二";
        assert_eq!(open_task_lines(body, true), vec!["- [ ] 一", "1. [ ] 二"]);
        assert_eq!(open_task_lines("- [ ] 第一行", false), vec!["- [ ] 第一行"]);
    }
}
