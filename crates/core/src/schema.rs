//! 文件結構的約定。UI（Yjs）和 core（yrs）都必須遵守這裡的名稱。
//!
//! - Workspace Doc（ID = [`WORKSPACE_DOC`]）：`nodes: Y.Map<nodeId, Y.Map>`，存放檔案樹；`people`（人員）、`labels`（標籤，見 `labels` 模組）、
//!   `classify`（自動分類的設定：`enabled`、`threshold`）。節點上的標籤欄位也見 `labels` 模組。
//!   `skills`（共用的 AI skill：`id → { name, description, blob, files, skipped, installed }`，`blob` 是內容的 blob ID；
//!   core 只在清理 blob 時用到，讀寫在 `packages/model/src/skills.ts`）。
//! - Note Doc（ID = nodeId，或 Database 的 rowId）：`body: Y.Text`、`props: Y.Map`。
//! - Database Doc（ID = nodeId）：`schema`、`rows`、`views`，見 `db` 模組。

use serde::{Deserialize, Serialize};
use yrs::{Any, Doc, GetString, Map, MapPrelim, MapRef, Out, ReadTxn, Transact, TransactionMut};

pub const WORKSPACE_DOC: &str = "workspace";
pub const NODES: &str = "nodes";
/// Workspace Doc 裡共用的 AI skill 的清單。
pub const SKILLS: &str = "skills";
pub const NOTE_BODY: &str = "body";
pub const NOTE_PROPS: &str = "props";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub enum NodeKind {
    Folder,
    Note,
    Database,
    /// HTML 頁面：正文（`body`）是 HTML 原始碼，在沙盒裡顯示。文件結構跟 Note 一樣。
    Html,
}

impl NodeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            NodeKind::Folder => "folder",
            NodeKind::Note => "note",
            NodeKind::Database => "database",
            NodeKind::Html => "html",
        }
    }
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "folder" => Some(NodeKind::Folder),
            "note" => Some(NodeKind::Note),
            "database" => Some(NodeKind::Database),
            "html" => Some(NodeKind::Html),
            _ => None,
        }
    }
}

/// 檔案樹裡的一個節點。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct NodeInfo {
    pub id: String,
    pub kind: NodeKind,
    pub title: String,
    /// 父節點 ID；空字串代表根目錄。
    pub parent: String,
    /// fractional index，用字串比較排序。
    pub order: String,
    pub trashed: bool,
}

pub(crate) fn any_str(v: Option<Out>) -> Option<String> {
    match v {
        Some(Out::Any(Any::String(s))) => Some(s.to_string()),
        _ => None,
    }
}

pub(crate) fn any_bool(v: Option<Out>) -> bool {
    matches!(v, Some(Out::Any(Any::Bool(true))))
}

/// 讀出整個檔案樹（不保證順序）。
pub fn read_nodes(doc: &Doc) -> Vec<NodeInfo> {
    let nodes = doc.get_or_insert_map(NODES);
    let txn = doc.transact();
    let mut out = Vec::new();
    for (id, v) in nodes.iter(&txn) {
        let Out::YMap(m) = v else { continue };
        let Some(kind) = any_str(m.get(&txn, "kind")).and_then(|k| NodeKind::parse(&k)) else {
            continue;
        };
        out.push(NodeInfo {
            id: id.to_string(),
            kind,
            title: any_str(m.get(&txn, "title")).unwrap_or_default(),
            parent: any_str(m.get(&txn, "parent")).unwrap_or_default(),
            order: any_str(m.get(&txn, "order")).unwrap_or_default(),
            trashed: any_bool(m.get(&txn, "trashed")),
        });
    }
    out
}

/// Database Doc 裡所有資料列的 ID（每一列的正文是另一份同 ID 的 Note Doc）。
pub fn row_ids(doc: &Doc) -> Vec<String> {
    let rows = doc.get_or_insert_map("rows");
    let txn = doc.transact();
    rows.keys(&txn).map(str::to_owned).collect()
}

/// 在檔案樹加入一個節點（給匯入和測試使用；一般情況下由 UI 透過 Yjs 寫入）。
pub fn insert_node(txn: &mut TransactionMut, nodes: &MapRef, node: &NodeInfo) {
    let m = nodes.insert(txn, node.id.as_str(), MapPrelim::default());
    m.insert(txn, "kind", node.kind.as_str());
    m.insert(txn, "title", node.title.as_str());
    m.insert(txn, "parent", node.parent.as_str());
    m.insert(txn, "order", node.order.as_str());
    m.insert(txn, "trashed", node.trashed);
}

/// 讀出 Note 的 Markdown 正文。
pub fn note_body(doc: &Doc) -> String {
    let text = doc.get_or_insert_text(NOTE_BODY);
    let txn = doc.transact();
    text.get_string(&txn)
}

/// 把完整狀態編碼成一筆 update（v1 格式，跟 Yjs 互通）。
pub fn encode_state(doc: &Doc) -> Vec<u8> {
    doc.transact().encode_state_as_update_v1(&yrs::StateVector::default())
}

/// 建立一份新的 Doc。**一定要用這個函式**，不要直接呼叫 `Doc::new()`：
/// yrs 預設用 UTF-8 位元組計算文字位置，Yjs 用 UTF-16；不統一的話中文的位置會錯，甚至 panic。
pub fn new_doc() -> Doc {
    Doc::with_options(doc_options(None))
}

/// 指定 client id 的版本（測試用）。
pub fn new_doc_with_client(client_id: u64) -> Doc {
    Doc::with_options(doc_options(Some(client_id)))
}

fn doc_options(client_id: Option<u64>) -> yrs::Options {
    let mut o = yrs::Options::default();
    o.offset_kind = yrs::OffsetKind::Utf16;
    if let Some(id) = client_id {
        o.client_id = yrs::block::ClientID::new(id);
    }
    o
}
