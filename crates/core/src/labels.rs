//! 標籤（跟 `packages/model/src/labels.ts` 一樣的結構）：
//!
//! - Workspace Doc 的 `labels: Y.Map<labelId, Y.Map>`：`name`、`description`、`color`、`order`、`auto`（沒有 = true）
//! - 檔案樹節點（`nodes.<id>`）上的 `label:<labelId>` = `"user" | "auto"`：貼著的標籤和來源
//!   （直接放在節點的 Y.Map 裡，不用巢狀的 Y.Map：兩個人同時第一次貼標籤時巢狀的只會留下一邊）
//!
//! 節點上另外還有 `suggest:<id>`、`dismiss:<id>`、`classified`（自動分類的建議和紀錄），只在 App 裡用，不匯出。

use std::collections::{BTreeMap, HashMap};

use serde::{Deserialize, Serialize};
use yrs::{Any, Doc, Map, MapPrelim, MapRef, Out, Transact, TransactionMut};

use crate::schema::{any_str, NODES};

pub const LABELS: &str = "labels";
/// 節點上貼著的標籤的鍵的前綴（`label:<labelId>`）。
pub const NODE_LABEL_PREFIX: &str = "label:";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LabelDef {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub color: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub order: String,
    #[serde(default = "yes", skip_serializing_if = "is_true")]
    pub auto: bool,
}

fn yes() -> bool {
    true
}
fn is_true(b: &bool) -> bool {
    *b
}

/// 標籤清單（依順序、名稱排序；名稱是空的跳過）。
pub fn read_labels(ws_doc: &Doc) -> Vec<LabelDef> {
    let labels = ws_doc.get_or_insert_map(LABELS);
    let txn = ws_doc.transact();
    let mut out: Vec<LabelDef> = labels
        .iter(&txn)
        .filter_map(|(id, v)| {
            let Out::YMap(m) = v else { return None };
            let name = any_str(m.get(&txn, "name")).unwrap_or_default();
            if name.trim().is_empty() {
                return None;
            }
            Some(LabelDef {
                id: id.to_string(),
                name,
                description: any_str(m.get(&txn, "description")).unwrap_or_default(),
                color: any_str(m.get(&txn, "color")).unwrap_or_default(),
                order: any_str(m.get(&txn, "order")).unwrap_or_default(),
                auto: !matches!(m.get(&txn, "auto"), Some(Out::Any(Any::Bool(false)))),
            })
        })
        .collect();
    out.sort_by(|a, b| a.order.cmp(&b.order).then_with(|| a.name.cmp(&b.name)).then_with(|| a.id.cmp(&b.id)));
    out
}

/// 每個節點貼著的標籤：節點 ID → (標籤 ID → 來源)。只列出還在清單裡的標籤；沒有標籤的節點不列出。
pub fn read_node_labels(ws_doc: &Doc) -> HashMap<String, BTreeMap<String, String>> {
    let known: std::collections::HashSet<String> = read_labels(ws_doc).into_iter().map(|l| l.id).collect();
    let nodes = ws_doc.get_or_insert_map(NODES);
    let txn = ws_doc.transact();
    let mut out = HashMap::new();
    for (id, v) in nodes.iter(&txn) {
        let Out::YMap(node) = v else { continue };
        let m: BTreeMap<String, String> = node
            .iter(&txn)
            .filter_map(|(k, src)| k.strip_prefix(NODE_LABEL_PREFIX).map(|l| (l, src)))
            .filter(|(l, _)| known.contains(*l))
            .map(|(l, src)| {
                let src = match src {
                    Out::Any(Any::String(s)) if &*s == "auto" => "auto",
                    _ => "user",
                };
                (l.to_string(), src.to_string())
            })
            .collect();
        if !m.is_empty() {
            out.insert(id.to_string(), m);
        }
    }
    out
}

/// 寫入一個標籤（匯入用）。
pub fn insert_label(txn: &mut TransactionMut, labels: &MapRef, l: &LabelDef) {
    let m = labels.insert(txn, l.id.as_str(), MapPrelim::default());
    m.insert(txn, "name", l.name.as_str());
    m.insert(txn, "description", l.description.as_str());
    if !l.color.is_empty() {
        m.insert(txn, "color", l.color.as_str());
    }
    if !l.order.is_empty() {
        m.insert(txn, "order", l.order.as_str());
    }
    if !l.auto {
        m.insert(txn, "auto", false);
    }
}

/// 在節點上寫入貼著的標籤（匯入用；節點要先用 `insert_node` 建好）。
pub fn set_node_labels(txn: &mut TransactionMut, nodes: &MapRef, node_id: &str, labels: &BTreeMap<String, String>) {
    if labels.is_empty() {
        return;
    }
    let Some(Out::YMap(node)) = nodes.get(txn, node_id) else { return };
    for (id, src) in labels {
        node.insert(txn, format!("{NODE_LABEL_PREFIX}{id}"), if src == "auto" { "auto" } else { "user" });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::{insert_node, new_doc, NodeInfo, NodeKind};

    #[test]
    fn round_trip() {
        let d = new_doc();
        let labels = d.get_or_insert_map(LABELS);
        let nodes = d.get_or_insert_map(NODES);
        {
            let mut txn = d.transact_mut();
            let mk = |id: &str, name: &str, order: &str, auto| LabelDef { id: id.into(), name: name.into(), description: format!("{name}的說明"), color: "blue".into(), order: order.into(), auto };
            insert_label(&mut txn, &labels, &mk("l2", "生活", "000002", false));
            insert_label(&mut txn, &labels, &mk("l1", "工作", "000001", true));
            insert_label(&mut txn, &labels, &mk("l3", " ", "000003", true)); // 名稱空白：不算
            insert_node(&mut txn, &nodes, &NodeInfo { id: "n1".into(), kind: NodeKind::Note, title: "週會".into(), parent: String::new(), order: "a0".into(), trashed: false });
            let tags: BTreeMap<String, String> = [("l1", "auto"), ("l2", "user"), ("gone", "user")].iter().map(|(a, b)| (a.to_string(), b.to_string())).collect();
            set_node_labels(&mut txn, &nodes, "n1", &tags);
        }
        let read = read_labels(&d);
        assert_eq!(read.iter().map(|l| l.id.as_str()).collect::<Vec<_>>(), ["l1", "l2"]);
        assert!(read[0].auto && !read[1].auto);
        let n = read_node_labels(&d);
        // 已刪除（不在清單裡）的標籤不列出
        assert_eq!(n["n1"].iter().map(|(a, b)| (a.as_str(), b.as_str())).collect::<Vec<_>>(), [("l1", "auto"), ("l2", "user")]);
    }
}
