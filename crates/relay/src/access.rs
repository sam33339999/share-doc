//! 某個人在 room 裡能存取哪些文件（單篇權限用）。
//!
//! - 實際權限 = max(工作區角色, 這個節點和所有祖先節點上的 grant)。資料列的正文 Doc 跟著它的資料庫
//! - 成員（有工作區角色）看得到所有文件；grant 只會把某些文件的權限提高
//! - 訪客（沒有工作區角色、只有 grant）只看得到分享給他的子樹：分享資料夾 → 底下所有節點；
//!   分享資料庫 → 資料庫 Doc 和每一列的正文 Doc；分享筆記 → 本身。**看不到 Workspace Doc**（檔案樹），
//!   其他頁面的標題不會洩漏；要顯示的標題由 [`Access::shared_nodes`] 提供

use std::collections::{HashMap, HashSet};

use sd_core::schema::{read_nodes, row_ids, NodeInfo, NodeKind, WORKSPACE_DOC};
use sd_core::sync::Message;
use sd_core::Workspace;
use serde::Serialize;

use crate::auth::Role;

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Access {
    /// 工作區角色；None = 訪客。
    pub workspace: Option<Role>,
    /// 因為 grant 而有的權限（只列比工作區角色高的；訪客的話就是全部能存取的文件）。
    pub docs: HashMap<String, Role>,
    /// 訪客看得到的節點（顯示用，不含資料列）。
    nodes: Vec<SharedNode>,
}

/// 訪客的側欄要顯示的節點。parent 不在可見範圍內時是空字串（顯示在最上層）。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SharedNode {
    pub id: String,
    pub kind: &'static str,
    pub title: String,
    pub parent: String,
    pub order: String,
    pub role: Role,
    /// E2EE 的工作區：Relay 看不到標題和排序（title、order 是空的），這是用那一頁的金鑰加密的 `{title, order}`。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meta: Option<String>,
}

fn kind_str(k: NodeKind) -> &'static str {
    match k {
        NodeKind::Folder => "folder",
        NodeKind::Note => "note",
        NodeKind::Database => "database",
    }
}

impl Access {
    /// 只有工作區角色、沒有 grant（不用讀檔案樹）。
    pub fn member(role: Role) -> Self {
        Self { workspace: Some(role), ..Default::default() }
    }

    /// 依檔案樹和 grant 計算。
    pub fn compute(ws: &mut Workspace, workspace: Option<Role>, grants: &[(String, Role)]) -> Self {
        if grants.is_empty() {
            return Self { workspace, ..Default::default() };
        }
        let nodes: Vec<NodeInfo> = ws.doc(WORKSPACE_DOC).map(read_nodes).unwrap_or_default();
        Self::compute_nodes(&nodes, |id| ws.doc(id).map(row_ids).unwrap_or_default(), &HashMap::new(), workspace, grants)
    }

    /// E2EE 的工作區：依客戶端上傳的權限索引計算（Relay 看不到檔案樹）。`index` 是 (ID, 上層, 種類, 加密的標題)。
    pub fn compute_index(index: &[(String, String, String, Option<String>)], workspace: Option<Role>, grants: &[(String, Role)]) -> Self {
        if grants.is_empty() {
            return Self { workspace, ..Default::default() };
        }
        let kind = |k: &str| match k {
            "folder" => Some(NodeKind::Folder),
            "note" => Some(NodeKind::Note),
            "database" => Some(NodeKind::Database),
            _ => None,
        };
        let nodes: Vec<NodeInfo> = index
            .iter()
            .filter_map(|(id, parent, k, _)| kind(k).map(|kind| NodeInfo { id: id.clone(), kind, title: String::new(), parent: parent.clone(), order: String::new(), trashed: false }))
            .collect();
        let mut rows: HashMap<&str, Vec<String>> = HashMap::new();
        for (id, parent, k, _) in index {
            if k == "row" {
                rows.entry(parent.as_str()).or_default().push(id.clone());
            }
        }
        let meta: HashMap<String, String> = index.iter().filter_map(|(id, _, _, m)| m.clone().map(|m| (id.clone(), m))).collect();
        Self::compute_nodes(&nodes, |id| rows.get(id).cloned().unwrap_or_default(), &meta, workspace, grants)
    }

    fn compute_nodes(nodes: &[NodeInfo], mut rows_of: impl FnMut(&str) -> Vec<String>, meta: &HashMap<String, String>, workspace: Option<Role>, grants: &[(String, Role)]) -> Self {
        let by_id: HashMap<&str, &NodeInfo> = nodes.iter().map(|n| (n.id.as_str(), n)).collect();
        let mut kids: HashMap<&str, Vec<&NodeInfo>> = HashMap::new();
        for n in nodes {
            kids.entry(n.parent.as_str()).or_default().push(n);
        }
        // 每個節點的權限 = 它和祖先上的 grant 取最高
        let mut node_role: HashMap<&str, Role> = HashMap::new();
        for (doc, role) in grants {
            let Some(root) = by_id.get(doc.as_str()) else { continue };
            let mut stack = vec![*root];
            let mut seen = HashSet::new();
            while let Some(n) = stack.pop() {
                if !seen.insert(n.id.as_str()) {
                    continue;
                }
                let e = node_role.entry(n.id.as_str()).or_insert(*role);
                *e = (*e).max(*role);
                stack.extend(kids.get(n.id.as_str()).into_iter().flatten().copied());
            }
        }
        let mut docs: HashMap<String, Role> = HashMap::new();
        let mut shared = Vec::new();
        for (id, role) in &node_role {
            let n = by_id[id];
            docs.insert((*id).to_owned(), *role);
            if n.kind == NodeKind::Database {
                for row in rows_of(id) {
                    docs.insert(row, *role);
                }
            }
            if workspace.is_none() {
                let parent = if node_role.contains_key(n.parent.as_str()) { n.parent.clone() } else { String::new() };
                shared.push(SharedNode { id: n.id.clone(), kind: kind_str(n.kind), title: n.title.clone(), parent, order: n.order.clone(), role: *role, meta: meta.get(&n.id).cloned() });
            }
        }
        shared.sort_by(|a, b| a.order.cmp(&b.order).then(a.id.cmp(&b.id)));
        // 成員：只留下比工作區角色高的
        if let Some(w) = workspace {
            docs.retain(|_, r| *r > w);
        }
        Self { workspace, docs, nodes: shared }
    }

    pub fn guest(&self) -> bool {
        self.workspace.is_none()
    }

    pub fn role_for(&self, doc: &str) -> Option<Role> {
        self.workspace.max(self.docs.get(doc).copied())
    }

    pub fn can_read(&self, doc: &str) -> bool {
        self.role_for(doc).is_some()
    }

    pub fn can_write(&self, doc: &str) -> bool {
        self.role_for(doc).is_some_and(Role::can_write)
    }

    /// 什麼都看不到了（訪客的 grant 全被拿掉、分享的頁面被永久刪除）。
    pub fn is_empty(&self) -> bool {
        self.workspace.is_none() && self.docs.is_empty()
    }

    /// 寫進資料庫或檔案樹的修改，可能讓能存取的文件改變（新的資料列、分享的資料夾底下多了筆記）。
    pub fn affected_by(&self, doc: &str) -> bool {
        doc == WORKSPACE_DOC || self.nodes.iter().any(|n| n.id == doc && n.kind == "database") || (self.workspace.is_some() && !self.docs.is_empty())
    }

    /// 訪客看得到的節點（給 `/api/rooms/{room}/shared`）。
    pub fn shared_nodes(&self) -> &[SharedNode] {
        &self.nodes
    }

    /// 送給客戶端的 Access 訊息：工作區角色（訪客是空字串）和單篇的權限（依 ID 排序，方便比較有沒有變）。
    pub fn message(&self) -> Message {
        let mut docs: Vec<(String, String)> = self.docs.iter().map(|(d, r)| (d.clone(), r.as_str().to_owned())).collect();
        docs.sort();
        Message::Access { role: self.workspace.map(|r| r.as_str().to_owned()).unwrap_or_default(), docs }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sd_core::schema::{insert_node, new_doc, NODES};
    use sd_core::MemoryStore;
    use yrs::{Map, ReadTxn, Transact};

    fn tree(ws: &mut Workspace, nodes: &[(&str, NodeKind, &str)]) {
        let d = new_doc();
        let m = d.get_or_insert_map(NODES);
        {
            let mut txn = d.transact_mut();
            for (i, (id, kind, parent)) in nodes.iter().enumerate() {
                insert_node(&mut txn, &m, &NodeInfo { id: (*id).into(), kind: *kind, title: format!("標題 {id}"), parent: (*parent).into(), order: format!("a{i}"), trashed: false });
            }
        }
        ws.apply_update(WORKSPACE_DOC, &d.transact().encode_state_as_update_v1(&Default::default())).unwrap();
    }

    fn rows(ws: &mut Workspace, db: &str, ids: &[&str]) {
        let d = new_doc();
        let m = d.get_or_insert_map("rows");
        {
            let mut txn = d.transact_mut();
            for id in ids {
                m.insert(&mut txn, *id, yrs::MapPrelim::default());
            }
        }
        ws.apply_update(db, &d.transact().encode_state_as_update_v1(&Default::default())).unwrap();
    }

    fn ws() -> Workspace {
        let mut w = Workspace::open(Box::new(MemoryStore::new()));
        // folder/
        //   note-a
        //   db（列 r1、r2）
        // note-b
        tree(&mut w, &[("folder", NodeKind::Folder, ""), ("note-a", NodeKind::Note, "folder"), ("db", NodeKind::Database, "folder"), ("note-b", NodeKind::Note, "")]);
        rows(&mut w, "db", &["r1", "r2"]);
        w
    }

    #[test]
    fn guest_sees_only_the_shared_subtree_and_rows() {
        let mut w = ws();
        let a = Access::compute(&mut w, None, &[("folder".into(), Role::Viewer)]);
        assert!(a.guest());
        for d in ["folder", "note-a", "db", "r1", "r2"] {
            assert_eq!(a.role_for(d), Some(Role::Viewer), "{d}");
        }
        assert!(!a.can_read("note-b"));
        assert!(!a.can_read(WORKSPACE_DOC), "訪客看不到檔案樹");
        assert!(!a.can_write("note-a"));
        let titles: Vec<_> = a.shared_nodes().iter().map(|n| (n.id.as_str(), n.parent.as_str())).collect();
        assert_eq!(titles, [("folder", ""), ("note-a", "folder"), ("db", "folder")]);

        // 分享資料庫：資料庫和每一列
        let b = Access::compute(&mut w, None, &[("db".into(), Role::Editor)]);
        assert!(b.can_write("db") && b.can_write("r1") && b.can_write("r2"));
        assert!(!b.can_read("folder") && !b.can_read("note-a"));
        assert_eq!(b.shared_nodes()[0].parent, "", "父節點看不到時放在最上層");
    }

    #[test]
    fn grants_only_raise_member_roles() {
        let mut w = ws();
        let a = Access::compute(&mut w, Some(Role::Viewer), &[("note-a".into(), Role::Editor), ("note-b".into(), Role::Viewer)]);
        assert!(!a.guest());
        assert!(a.can_read("note-b") && a.can_read(WORKSPACE_DOC), "成員看得到全部");
        assert!(a.can_write("note-a"), "提高成 editor");
        assert!(!a.can_write("note-b") && !a.can_write(WORKSPACE_DOC));
        assert_eq!(a.docs.len(), 1, "只列出比工作區角色高的");
        let Message::Access { role, docs } = a.message() else { panic!() };
        assert_eq!((role.as_str(), docs), ("viewer", vec![("note-a".to_string(), "editor".to_string())]));
    }

    #[test]
    fn grant_on_a_missing_node_gives_nothing() {
        let mut w = ws();
        let a = Access::compute(&mut w, None, &[("gone".into(), Role::Editor)]);
        assert!(a.is_empty());
    }
}
