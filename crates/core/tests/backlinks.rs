//! 反向連結：筆記和資料列的正文裡有 [[標題]]，就算連到那篇。

use sd_core::schema::{encode_state, insert_node, new_doc, NodeInfo, NodeKind, NODES, NOTE_BODY, WORKSPACE_DOC};
use sd_core::search::HitKind;
use sd_core::{MemoryStore, Workspace};
use yrs::updates::decoder::Decode;
use yrs::{Map, MapPrelim, ReadTxn, Text, Transact};

fn node(id: &str, kind: NodeKind, title: &str, parent: &str) -> NodeInfo {
    NodeInfo { id: id.into(), kind, title: title.into(), parent: parent.into(), order: "a".into(), trashed: false }
}

/// 從目前狀態修改某份文件（跟 UI 一樣送出差異）。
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

fn set_node(ws: &mut Workspace, id: &str, key: &str, value: yrs::Any) {
    edit(ws, WORKSPACE_DOC, |d| {
        let nodes = d.get_or_insert_map(NODES);
        let mut txn = d.transact_mut();
        if let Some(yrs::Out::YMap(m)) = nodes.get(&txn, id) {
            m.insert(&mut txn, key, value);
        }
    });
}

fn fixture() -> Workspace {
    let mut ws = Workspace::open(Box::new(MemoryStore::new()));
    let tree = new_doc();
    {
        let nodes = tree.get_or_insert_map(NODES);
        let mut txn = tree.transact_mut();
        for n in [
            node("target", NodeKind::Note, "目標筆記", ""),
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

    // 資料庫有一列 r1
    let db = new_doc();
    {
        let rows = db.get_or_insert_map("rows");
        let schema = db.get_or_insert_map("schema");
        let mut txn = db.transact_mut();
        let t = schema.insert(&mut txn, "title", MapPrelim::default());
        t.insert(&mut txn, "name", "名稱");
        t.insert(&mut txn, "type", "title");
        t.insert(&mut txn, "order", "a0");
        let r = rows.insert(&mut txn, "r1", MapPrelim::default());
        r.insert(&mut txn, "title", "寫文件");
        r.insert(&mut txn, "_order", "a1");
        r.insert(&mut txn, "_created", 0.0);
    }
    ws.apply_update("db", &encode_state(&db)).unwrap();

    set_body(&mut ws, "a", "開頭\n請看 [[目標筆記]] 的說明\n```\n[[目標筆記]] 在程式碼裡不算\n```");
    set_body(&mut ws, "b", "[[目標筆記|別名]] 和 [[其他]]");
    set_body(&mut ws, "c", "[[目標筆記]]");
    set_body(&mut ws, "r1", "參考 [[目標筆記]]");
    ws
}

fn ids(ws: &mut Workspace, title: &str) -> Vec<String> {
    ws.backlinks(title).unwrap().into_iter().map(|b| b.id).collect()
}

#[test]
fn finds_notes_and_rows() {
    let mut ws = fixture();
    let links = ws.backlinks("目標筆記").unwrap();
    // 依標題排序：丙、乙、寫文件、甲
    let summary: Vec<(&str, HitKind, Option<&str>)> = links.iter().map(|b| (b.id.as_str(), b.kind, b.db_id.as_deref())).collect();
    assert_eq!(
        summary,
        vec![("c", HitKind::Note, None), ("b", HitKind::Note, None), ("r1", HitKind::Row, Some("db")), ("a", HitKind::Note, None)]
    );
    let a = links.iter().find(|b| b.id == "a").unwrap();
    assert_eq!(a.lines, vec!["請看 [[目標筆記]] 的說明"], "程式碼區塊裡的不算，摘要是那一行");
    assert_eq!(a.title, "甲");
    // 大小寫、前後空白都不影響
    assert_eq!(ids(&mut ws, "其他"), vec!["b"]);
    assert!(ids(&mut ws, "  ").is_empty());
    assert!(ids(&mut ws, "沒有人連").is_empty());
}

#[test]
fn incremental_updates_and_trash() {
    let mut ws = fixture();
    assert_eq!(ids(&mut ws, "目標筆記").len(), 4);

    // 改掉連結
    set_body(&mut ws, "b", "不再連了");
    assert_eq!(ids(&mut ws, "目標筆記"), vec!["c", "r1", "a"]);

    // 祖先在垃圾桶裡也不算
    set_node(&mut ws, "folder", "trashed", yrs::Any::Bool(true));
    assert_eq!(ids(&mut ws, "目標筆記"), vec!["r1", "a"]);
    // 資料庫在垃圾桶裡，它的資料列也不算
    set_node(&mut ws, "db", "trashed", yrs::Any::Bool(true));
    assert_eq!(ids(&mut ws, "目標筆記"), vec!["a"]);

    // 改標題：連結的文字沒變，所以用新標題查不到、用舊標題查得到（UI 用目前標題查）
    set_node(&mut ws, "a", "title", yrs::Any::from("新的甲"));
    let l = ws.backlinks("目標筆記").unwrap();
    assert_eq!(l[0].title, "新的甲");
}

#[test]
fn latin_titles_are_case_insensitive() {
    let mut ws = fixture();
    set_body(&mut ws, "a", "see [[Project Plan]] and [[project plan|plan]]");
    let l = ws.backlinks("PROJECT PLAN").unwrap();
    assert_eq!(l.len(), 1);
    assert_eq!(l[0].lines, vec!["see [[Project Plan]] and [[project plan|plan]]"], "同一行只出現一次");
}
