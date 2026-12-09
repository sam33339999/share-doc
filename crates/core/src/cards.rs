//! 複習卡片：找出正文裡可能有卡片的筆記和資料列，給「複習」頁用。
//!
//! 卡片的語法（`問題 :: 答案`、`{{挖空}}`、書的摘錄）只在 TS 解析（`packages/model/src/cards.ts`），編輯器的顯示、複習頁、MCP 都用同一份。
//! 這裡只做便宜的初步篩選：程式碼區塊以外有沒有哪一行出現這些記號。有的話把整份正文交給 UI，沒有卡片的頁面就不用讀出來。
//! 篩選只能多不能少（多的 UI 解析後是零張，沒關係）。
//!
//! 結果在搜尋索引更新時一起快取（見 search.rs），查詢只是掃一遍快取。

use serde::Serialize;

use crate::search::HitKind;

/// 這一行可能是卡片：問答的 ` :: `、挖空的 `{{…}}`、摘錄下面連回書裡的連結。
fn maybe_card(line: &str) -> bool {
    line.contains(" :: ") || line.contains("](book:") || line.find("{{").is_some_and(|i| line[i + 2..].contains("}}"))
}

/// 正文裡（程式碼區塊以外）有沒有可能是卡片的行。`skip_first`：資料列的第一行是欄位文字。
pub fn has_cards(body: &str, skip_first: bool) -> bool {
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
        if maybe_card(line) {
            return true;
        }
    }
    false
}

/// 一頁可能有卡片的正文。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct CardPage {
    /// 筆記是節點 ID；資料列是 rowId。
    pub id: String,
    pub kind: HitKind,
    /// 筆記或資料列的標題。
    pub title: String,
    /// 資料列所屬的資料庫。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub db_id: Option<String>,
    /// 正文（Markdown 原始碼；資料列不含欄位文字）。
    pub body: String,
}

impl crate::Workspace {
    /// 正文裡可能有複習卡片的筆記和資料列，依標題排序，最多 `limit` 頁。垃圾桶裡的不算。
    pub fn card_pages(&mut self, limit: usize) -> crate::Result<Vec<CardPage>> {
        self.refresh_index()?;
        let trashed = self.trash_checker()?;
        let mut pages: Vec<&crate::search::Entry> =
            self.search.index.with_cards().filter(|e| !trashed(e.db_id.as_deref().unwrap_or(&e.id))).collect();
        pages.sort_by(|a, b| a.title.cmp(&b.title).then_with(|| a.id.cmp(&b.id)));
        Ok(pages
            .into_iter()
            .take(limit)
            .map(|e| CardPage {
                id: e.id.clone(),
                kind: e.kind,
                title: e.title.clone(),
                db_id: e.db_id.clone(),
                body: match e.kind {
                    HitKind::Row => e.body.split_once('\n').map(|(_, rest)| rest).unwrap_or_default().to_string(),
                    _ => e.body.clone(),
                },
            })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_card_markers_outside_fences() {
        assert!(has_cards("光合作用的產物 :: 葡萄糖和氧氣", false));
        assert!(has_cards("台灣最高的山是{{玉山}}", false));
        assert!(has_cards("> 引文\n>\n> — [第一章](book:0123abcd#i=0&f=0.100)", false));
        assert!(!has_cards("一般的筆記\nstd::vec::Vec\n{{ 沒有結尾", false));
        assert!(!has_cards("```\n問題 :: 答案\n```\n~~~\n{{挖空}}\n~~~", false));
        // 資料列的第一行是欄位文字
        assert!(!has_cards("欄位 :: 不算\n正文", true));
        assert!(has_cards("欄位\n問題 :: 答案", true));
    }
}
