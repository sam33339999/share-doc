//! 我的任務：所有筆記和資料列正文裡沒完成的待辦（`- [ ]`）。

use sd_core::schema::{encode_state, insert_node, new_doc, NodeInfo, NodeKind, NODES, NOTE_BODY, WORKSPACE_DOC};
use sd_core::search::HitKind;
use sd_core::{MemoryStore, Workspace};
use yrs::updates::decoder::Decode;
use yrs::{Map, MapPrelim, ReadTxn, Text, Transact};

fn node(id: &str, kind: NodeKind, title: &str, parent: &str) -> NodeInfo {
    NodeInfo { id: id.into(), kind, title: title.into(), parent: parent.into(), order: "a".into(), trashed: false }
}

fn edit(ws: &mut Workspace, id: &str, f: impl FnOnce(&yrs::Doc)) {
    let d = new_doc();
    let state = ws.load_doc(id).unwrap();
    d.transact_mut().apply_update(yrs::Update::decode_v1(&state).unwrap()).unwrap();
    let sv = d.transact().state_vector();
    f(&d);
    let diff = d.transact().encode_state_as_update_v1(&sv);
    ws.apply_update(id, &diff).unwrap();
}

fn set_body(ws: &mut Workspace, id: &str, text: &str) {
    edit(ws, id, |d| {
        let t = d.get_or_insert_text(NOTE_BODY);
        let mut txn = d.transact_mut();
        let len = t.len(&txn);
        t.remove_range(&mut txn, 0, len);
        t.insert(&mut txn, 0, text);
    });
}

fn fixture() -> Workspace {
    let mut ws = Workspace::open(Box::new(MemoryStore::new()));
    let tree = new_doc();
    {
        let nodes = tree.get_or_insert_map(NODES);
        let mut txn = tree.transact_mut();
        for n in [
            node("a", NodeKind::Note, "甲", ""),
            node("b", NodeKind::Note, "乙", ""),
            node("folder", NodeKind::Folder, "資料夾", ""),
            node("c", NodeKind::Note, "丙", "folder"),
            node("db", NodeKind::Database, "任務", ""),
        ] {
            insert_node(&mut txn, &nodes, &n);
        }
    }
    ws.apply_update(WORKSPACE_DOC, &encode_state(&tree)).unwrap();

    // 資料庫有一列 r1，文字欄位裡有換行和像待辦的文字（不算）
    let db = new_doc();
    {
        let rows = db.get_or_insert_map("rows");
        let schema = db.get_or_insert_map("schema");
        let mut txn = db.transact_mut();
        let t = schema.insert(&mut txn, "title", MapPrelim::default());
        t.insert(&mut txn, "name", "名稱");
        t.insert(&mut txn, "type", "title");
        t.insert(&mut txn, "order", "a0");
        let p = schema.insert(&mut txn, "note", MapPrelim::default());
        p.insert(&mut txn, "name", "備註");
        p.insert(&mut txn, "type", "text");
        p.insert(&mut txn, "order", "a1");
        let r = rows.insert(&mut txn, "r1", MapPrelim::default());
        r.insert(&mut txn, "title", "寫文件");
        r.insert(&mut txn, "note", "第一行\n- [ ] 欄位裡的不算");
        r.insert(&mut txn, "_order", "a1");
        r.insert(&mut txn, "_created", 0.0);
    }
    ws.apply_update("db", &encode_state(&db)).unwrap();

    set_body(&mut ws, "a", "- [ ] 寫報告 @小明\n- [x] 做完了\n```\n- [ ] 程式碼裡\n```\n  1. [ ] 縮排的編號");
    set_body(&mut ws, "b", "沒有待辦");
    set_body(&mut ws, "c", "- [ ] 資料夾裡的");
    set_body(&mut ws, "r1", "- [ ] 資料列的待辦");
    ws
}

fn summary(ws: &mut Workspace) -> Vec<(String, String)> {
    ws.open_tasks(100).unwrap().into_iter().map(|t| (t.id, t.text)).collect()
}

#[test]
fn lists_open_tasks_in_notes_and_rows() {
    let mut ws = fixture();
    let tasks = ws.open_tasks(100).unwrap();
    // 依標題排序：丙、寫文件、甲；同一頁照正文的順序
    let got: Vec<(&str, HitKind, Option<&str>, &str, &str)> =
        tasks.iter().map(|t| (t.id.as_str(), t.kind, t.db_id.as_deref(), t.text.as_str(), t.line.as_str())).collect();
    assert_eq!(
        got,
        vec![
            ("c", HitKind::Note, None, "資料夾裡的", "- [ ] 資料夾裡的"),
            ("r1", HitKind::Row, Some("db"), "資料列的待辦", "- [ ] 資料列的待辦"),
            ("a", HitKind::Note, None, "寫報告 @小明", "- [ ] 寫報告 @小明"),
            ("a", HitKind::Note, None, "縮排的編號", "  1. [ ] 縮排的編號"),
        ]
    );
    assert_eq!(tasks[1].title, "寫文件");
    assert_eq!(ws.open_tasks(2).unwrap().len(), 2, "最多 limit 則");
}

#[test]
fn updates_when_checked_and_skips_trash() {
    let mut ws = fixture();
    set_body(&mut ws, "a", "- [x] 寫報告 @小明");
    assert_eq!(summary(&mut ws), vec![("c".into(), "資料夾裡的".into()), ("r1".into(), "資料列的待辦".into())]);
    edit(&mut ws, WORKSPACE_DOC, |d| {
        let nodes = d.get_or_insert_map(NODES);
        let mut txn = d.transact_mut();
        for id in ["folder", "db"] {
            if let Some(yrs::Out::YMap(m)) = nodes.get(&txn, id) {
                m.insert(&mut txn, "trashed", true);
            }
        }
    });
    assert!(summary(&mut ws).is_empty(), "資料夾、資料庫在垃圾桶裡，裡面的都不算");
}
