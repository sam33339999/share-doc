//! Database 引擎的整合測試：資料直接用 yrs 寫進 Doc（模擬 UI 透過 Yjs 寫入），再查詢。

use sd_core::db::{check_formula, query_view, Clock};
use sd_core::schema::{encode_state, new_doc};
use sd_core::{MemoryStore, Workspace};
use serde_json::json;
use yrs::updates::decoder::Decode;
use yrs::{Any, Doc, Map, MapPrelim, ReadTxn, Transact};

fn any(v: serde_json::Value) -> Any {
    match v {
        serde_json::Value::Null => Any::Null,
        serde_json::Value::Bool(b) => Any::Bool(b),
        serde_json::Value::Number(n) => Any::from(n.as_f64().unwrap()),
        serde_json::Value::String(s) => Any::from(s),
        serde_json::Value::Array(a) => Any::from(a.into_iter().map(any).collect::<Vec<_>>()),
        serde_json::Value::Object(o) => {
            Any::from(o.into_iter().map(|(k, v)| (k, any(v))).collect::<std::collections::HashMap<_, _>>())
        }
    }
}

struct Db {
    doc: Doc,
}

impl Db {
    fn new() -> Self {
        let d = Db { doc: new_doc() };
        d.prop("title", "名稱", "title", json!({}));
        d
    }
    fn set(&self, root: &str, id: &str, fields: serde_json::Value) {
        let m = self.doc.get_or_insert_map(root);
        let mut txn = self.doc.transact_mut();
        let entry = match m.get(&txn, id) {
            Some(yrs::Out::YMap(e)) => e,
            _ => m.insert(&mut txn, id, MapPrelim::default()),
        };
        for (k, v) in fields.as_object().unwrap() {
            entry.insert(&mut txn, k.as_str(), any(v.clone()));
        }
    }
    fn prop(&self, id: &str, name: &str, kind: &str, extra: serde_json::Value) {
        let mut f = json!({ "name": name, "type": kind, "order": format!("a{id}") });
        f.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        self.set("schema", id, f);
    }
    fn row(&self, id: &str, order: &str, values: serde_json::Value) {
        let mut f = json!({ "_order": order, "_created": 0 });
        f.as_object_mut().unwrap().extend(values.as_object().unwrap().clone());
        self.set("rows", id, f);
    }
    fn view(&self, id: &str, fields: serde_json::Value) {
        let mut f = json!({ "name": id, "type": "table", "order": "a0" });
        f.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        self.set("views", id, f);
    }
}

const CLOCK: Clock = Clock { now_ms: 1_795_996_800_000.0, tz_offset_min: 480 }; // 2026-11-30 08:00 (UTC+8)

/// 專案（projects）←relation→ 任務（tasks）
fn fixture() -> Workspace {
    let tasks = Db::new();
    tasks.prop("est", "估時", "number", json!({}));
    tasks.prop("done", "完成", "checkbox", json!({}));
    tasks.prop("due", "到期", "date", json!({}));
    tasks.row("t1", "a1", json!({ "title": "設計", "est": 3, "done": true, "due": "2026-12-01" }));
    tasks.row("t2", "a2", json!({ "title": "實作", "est": 5, "done": false, "due": "2026-12-10" }));
    tasks.row("t3", "a3", json!({ "title": "測試", "est": 2, "done": false }));

    let p = Db::new();
    p.prop("status", "狀態", "select", json!({ "options": [
        { "id": "o1", "name": "規劃中", "color": "gray" },
        { "id": "o2", "name": "進行中", "color": "blue" },
        { "id": "o3", "name": "完成", "color": "green" }
    ]}));
    p.prop("tags", "標籤", "multi_select", json!({ "options": [
        { "id": "x", "name": "前端" }, { "id": "y", "name": "後端" }
    ]}));
    p.prop("budget", "預算", "number", json!({}));
    p.prop("tasks", "任務", "relation", json!({ "target": "tasks" }));
    p.prop("hours", "總估時", "rollup", json!({ "rollup": { "relation": "tasks", "target": "est", "fn": "sum" } }));
    p.prop("progress", "完成率", "rollup", json!({ "rollup": { "relation": "tasks", "target": "done", "fn": "percent_checked" } }));
    p.prop("next", "最早到期", "rollup", json!({ "rollup": { "relation": "tasks", "target": "due", "fn": "earliest" } }));
    p.prop("cost", "每小時預算", "formula", json!({ "formula": "round(prop(\"預算\") / prop(\"總估時\"), 1)" }));
    p.prop("label", "標示", "formula", json!({ "formula": "if(prop(\"完成率\") >= 50, \"🟢 \", \"🔴 \") + prop(\"名稱\")" }));
    p.row("p1", "a1", json!({ "title": "官網改版", "status": "o2", "tags": ["x"], "budget": 1000, "tasks": ["t1", "t2"] }));
    p.row("p2", "a2", json!({ "title": "API", "status": "o1", "tags": ["y", "x"], "budget": 300, "tasks": ["t3", "missing"] }));
    p.row("p3", "a3", json!({ "title": "文件", "budget": "abc" }));
    p.view("all", json!({}));

    let mut ws = Workspace::open(Box::new(MemoryStore::new()));
    ws.apply_update("tasks", &encode_state(&tasks.doc)).unwrap();
    ws.apply_update("projects", &encode_state(&p.doc)).unwrap();
    ws
}

/// 從 workspace 目前的狀態開始修改（跟 UI 一樣），避免「同時插入同一個 key」的 LWW 不確定性。
fn edit(ws: &mut Workspace, id: &str, f: impl FnOnce(&Db)) {
    let d = Db { doc: new_doc() };
    let state = ws.load_doc(id).unwrap();
    d.doc.transact_mut().apply_update(yrs::Update::decode_v1(&state).unwrap()).unwrap();
    let before = d.doc.transact().state_vector();
    f(&d);
    let diff = d.doc.transact().encode_state_as_update_v1(&before);
    ws.apply_update(id, &diff).unwrap();
}

fn with_view(ws: &mut Workspace, fields: serde_json::Value) -> sd_core::db::ViewResult {
    edit(ws, "projects", |d| {
        // 每次都完整覆蓋檢視設定
        let mut f = json!({ "filters": [], "sorts": [], "groupBy": null, "filterMode": "and" });
        f.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        d.view("v", f);
    });
    query_view(ws, "projects", "v", CLOCK).unwrap()
}

#[test]
fn relation_rollup_formula() {
    let mut ws = fixture();
    let r = query_view(&mut ws, "projects", "all", CLOCK).unwrap();
    assert_eq!(r.rows, vec!["p1", "p2", "p3"]);
    assert_eq!(r.total, 3);
    let p1 = &r.computed["p1"];
    assert_eq!(p1["tasks"].display, "設計, 實作");
    assert_eq!(p1["tasks"].links.as_ref().unwrap().len(), 2);
    assert_eq!(p1["hours"].display, "8");
    assert_eq!(p1["progress"].display, "50");
    assert_eq!(p1["next"].display, "2026-12-01");
    assert_eq!(p1["cost"].display, "125");
    assert_eq!(p1["label"].display, "🟢 官網改版");
    // 不存在的 rowId 會被忽略
    let p2 = &r.computed["p2"];
    assert_eq!(p2["tasks"].display, "測試");
    assert_eq!(p2["hours"].display, "2");
    assert_eq!(p2["label"].display, "🔴 API");
    // 預算是文字 "abc"（例如欄位型別從文字改成數字）→ 讀成空值，不會讓整個查詢失敗
    let p3 = &r.computed["p3"];
    assert_eq!(p3["hours"].display, "0");
    assert!(p3["cost"].error.as_deref().unwrap().contains("除以 0"));
}

#[test]
fn filters() {
    let mut ws = fixture();
    let ids = |r: sd_core::db::ViewResult| r.rows;
    assert_eq!(ids(with_view(&mut ws, json!({ "filters": [{ "prop": "status", "op": "is", "value": "o2" }] }))), vec!["p1"]);
    assert_eq!(ids(with_view(&mut ws, json!({ "filters": [{ "prop": "status", "op": "is_empty" }] }))), vec!["p3"]);
    assert_eq!(ids(with_view(&mut ws, json!({ "filters": [{ "prop": "tags", "op": "contains", "value": "x" }] }))), vec!["p1", "p2"]);
    assert_eq!(ids(with_view(&mut ws, json!({ "filters": [{ "prop": "title", "op": "contains", "value": "api" }] }))), vec!["p2"]);
    assert_eq!(ids(with_view(&mut ws, json!({ "filters": [{ "prop": "budget", "op": "gt", "value": "500" }] }))), vec!["p1"]);
    assert_eq!(ids(with_view(&mut ws, json!({ "filters": [{ "prop": "hours", "op": "lte", "value": 2 }] }))), vec!["p2", "p3"]);
    assert_eq!(ids(with_view(&mut ws, json!({ "filters": [{ "prop": "tasks", "op": "contains", "value": "t3" }] }))), vec!["p2"]);
    assert_eq!(ids(with_view(&mut ws, json!({ "filters": [{ "prop": "next", "op": "before", "value": "2026-12-05" }] }))), vec!["p1"]);
    assert_eq!(ids(with_view(&mut ws, json!({ "filters": [{ "prop": "label", "op": "starts_with", "value": "🟢" }] }))), vec!["p1"]);
    // OR
    assert_eq!(
        ids(with_view(&mut ws, json!({ "filterMode": "or", "filters": [
            { "prop": "status", "op": "is", "value": "o1" }, { "prop": "status", "op": "is", "value": "o2" }
        ]}))),
        vec!["p1", "p2"]
    );
    // 還沒填值的條件不生效；不存在的欄位也不生效
    assert_eq!(ids(with_view(&mut ws, json!({ "filters": [{ "prop": "title", "op": "contains", "value": "" }, { "prop": "nope", "op": "is", "value": "x" }] }))).len(), 3);
}

#[test]
fn sorts() {
    let mut ws = fixture();
    let r = with_view(&mut ws, json!({ "sorts": [{ "prop": "budget", "desc": true }] }));
    assert_eq!(r.rows, vec!["p1", "p2", "p3"], "空值（p3）排在最後");
    let r = with_view(&mut ws, json!({ "sorts": [{ "prop": "budget" }] }));
    assert_eq!(r.rows, vec!["p2", "p1", "p3"], "升冪時空值也在最後");
    let r = with_view(&mut ws, json!({ "sorts": [{ "prop": "status" }] }));
    assert_eq!(r.rows, vec!["p2", "p1", "p3"], "select 依選項順序");
    let r = with_view(&mut ws, json!({ "sorts": [{ "prop": "hours", "desc": true }] }));
    assert_eq!(r.rows, vec!["p1", "p2", "p3"], "可以依 rollup 排序");
}

#[test]
fn groups() {
    let mut ws = fixture();
    let r = with_view(&mut ws, json!({ "groupBy": "status" }));
    let g = r.groups.unwrap();
    let summary: Vec<(String, Vec<String>)> = g.iter().map(|g| (g.label.clone(), g.rows.clone())).collect();
    assert_eq!(
        summary,
        vec![
            ("規劃中".into(), vec!["p2".to_string()]),
            ("進行中".into(), vec!["p1".to_string()]),
            ("完成".into(), vec![]),
            ("".into(), vec!["p3".to_string()]),
        ]
    );
    let r = with_view(&mut ws, json!({ "groupBy": "tags" }));
    let g = r.groups.unwrap();
    assert_eq!(g[0].rows, vec!["p1", "p2"], "multi_select：同一列可以出現在多個分組");
    assert_eq!(g[1].rows, vec!["p2"]);
    assert_eq!(g.last().unwrap().key, "", "沒有任何選項的列放在「無值」");
    assert_eq!(g.last().unwrap().rows, vec!["p3"]);

    // 同一個選項存了兩次（例如手改的匯入檔）：分組和公式都只算一次
    edit(&mut ws, "projects", |d| {
        d.row("p4", "a4", json!({ "title": "重複", "tags": ["y", "y", "gone"] }));
        d.prop("n_tags", "標籤數", "formula", json!({ "formula": "length(prop(\"標籤\"))" }));
    });
    let r = with_view(&mut ws, json!({ "groupBy": "tags" }));
    let g = r.groups.unwrap();
    assert_eq!(g[1].rows, vec!["p2", "p4"], "重複的選項不會讓同一列在同一欄出現兩次");
    assert_eq!(r.computed["p4"]["n_tags"].display, "1");
}

#[test]
fn relation_groups_and_limit() {
    let mut ws = fixture();
    let summary = |r: &sd_core::db::ViewResult| -> Vec<(String, String, Vec<String>)> {
        r.groups.as_ref().unwrap().iter().map(|g| (g.key.clone(), g.label.clone(), g.rows.clone())).collect()
    };
    let s = |x: &str| x.to_string();

    // 依 relation 分組：目標資料庫每一列一組（照列順序），不存在的連結忽略，沒有連結的放「無」
    let r = with_view(&mut ws, json!({ "groupBy": "tasks" }));
    assert_eq!(
        summary(&r),
        vec![
            (s("t1"), s("設計"), vec![s("p1")]),
            (s("t2"), s("實作"), vec![s("p1")]),
            (s("t3"), s("測試"), vec![s("p2")]),
            (s(""), s(""), vec![s("p3")]),
        ]
    );

    // 重複的連結只算一次（分組、rollup 都是）
    edit(&mut ws, "projects", |d| d.row("p3", "a3", json!({ "tasks": ["t2", "t2"] })));
    let r = with_view(&mut ws, json!({ "groupBy": "tasks" }));
    assert_eq!(summary(&r)[1].2, vec!["p1", "p3"]);
    assert_eq!(r.computed["p3"]["hours"].display, "5");

    // 只能連一筆：舊資料存了好幾筆也只看第一筆（顯示、rollup、分組、篩選都一樣）
    edit(&mut ws, "projects", |d| d.prop("tasks", "任務", "relation", json!({ "target": "tasks", "limit": 1 })));
    let r = with_view(&mut ws, json!({ "groupBy": "tasks" }));
    assert_eq!(summary(&r)[0].2, vec!["p1"]);
    assert_eq!(summary(&r)[1].2, vec!["p3"], "p1 的第二筆（t2）不再算進去");
    let links: Vec<String> = r.computed["p1"]["tasks"].links.as_ref().unwrap().iter().map(|l| l.id.clone()).collect();
    assert_eq!(links, vec!["t1"]);
    assert_eq!(r.computed["p1"]["hours"].display, "3");
    let r = with_view(&mut ws, json!({ "filters": [{ "prop": "tasks", "op": "contains", "value": "t2" }] }));
    assert_eq!(r.rows, vec!["p3"]);

    // 第一筆指向已刪除的列時，往後找第一筆存在的
    edit(&mut ws, "projects", |d| d.row("p2", "a2", json!({ "tasks": ["missing", "t3"] })));
    let r = with_view(&mut ws, json!({ "groupBy": "tasks" }));
    assert_eq!(summary(&r)[2].2, vec!["p2"]);
}

#[test]
fn formula_cycles_and_errors() {
    let mut ws = fixture();
    edit(&mut ws, "projects", |d| {
        d.prop("fa", "A", "formula", json!({ "formula": "prop(\"B\") + 1" }));
        d.prop("fb", "B", "formula", json!({ "formula": "prop(\"A\") + 1" }));
        d.prop("bad", "壞掉", "formula", json!({ "formula": "1 +" }));
    });
    let r = query_view(&mut ws, "projects", "all", CLOCK).unwrap();
    assert!(r.computed["p1"]["fa"].error.as_deref().unwrap().contains("循環引用"));
    assert!(r.prop_errors["bad"].contains("不完整"));
    // 其他欄位照常計算
    assert_eq!(r.computed["p1"]["hours"].display, "8");
}

#[test]
fn check_formula_reports_unknown_props() {
    let mut ws = fixture();
    assert!(check_formula(&mut ws, "projects", "prop(\"預算\") * 2").unwrap().ok);
    let c = check_formula(&mut ws, "projects", "prop(\"不存在\")").unwrap();
    assert!(!c.ok && c.error.unwrap().contains("不存在"));
    let c = check_formula(&mut ws, "projects", "round(1,").unwrap();
    assert!(!c.ok && c.pos.is_some());
}

#[test]
fn empty_database_and_missing_view() {
    let mut ws = Workspace::open(Box::new(MemoryStore::new()));
    let r = query_view(&mut ws, "nothing", "v", CLOCK).unwrap();
    assert!(r.rows.is_empty() && r.view_id.is_none());
}

#[test]
fn workspace_search_covers_notes_databases_and_rows() {
    use sd_core::schema::{insert_node, NodeInfo, NodeKind, NOTE_BODY, NODES, WORKSPACE_DOC};
    use yrs::Text;
    let mut ws = fixture();
    // 檔案樹：一篇筆記、兩個資料庫
    let tree = new_doc();
    {
        let nodes = tree.get_or_insert_map(NODES);
        let mut txn = tree.transact_mut();
        for (id, kind, title) in [("n1", NodeKind::Note, "週會"), ("projects", NodeKind::Database, "專案"), ("tasks", NodeKind::Database, "任務")] {
            insert_node(&mut txn, &nodes, &NodeInfo { id: id.into(), kind, title: title.into(), parent: String::new(), order: "a".into(), trashed: false });
        }
    }
    ws.apply_update(WORKSPACE_DOC, &encode_state(&tree)).unwrap();
    let note = new_doc();
    note.get_or_insert_text(NOTE_BODY).insert(&mut note.transact_mut(), 0, "討論官網改版的時程");
    ws.apply_update("n1", &encode_state(&note)).unwrap();
    // 資料列的正文
    let body = new_doc();
    body.get_or_insert_text(NOTE_BODY).insert(&mut body.transact_mut(), 0, "需要 Figma 稿");
    ws.apply_update("t1", &encode_state(&body)).unwrap();

    let ids = |ws: &mut Workspace, q: &str| ws.search(q, 10).unwrap().into_iter().map(|h| h.id).collect::<Vec<_>>();
    let hits = ids(&mut ws, "官網");
    assert!(hits.contains(&"n1".to_string()) && hits.contains(&"p1".to_string()), "{hits:?}");
    assert_eq!(ids(&mut ws, "figma"), vec!["t1"], "資料列的正文");
    assert_eq!(ids(&mut ws, "進行中"), vec!["p1"], "select 的選項名稱");
    let h = ws.search("設計", 10).unwrap();
    assert_eq!(h[0].db_id.as_deref(), Some("tasks"));

    // 修改後增量更新
    edit(&mut ws, "projects", |d| d.row("p1", "a1", json!({ "title": "新版網站" })));
    assert!(ids(&mut ws, "新版").contains(&"p1".to_string()));
    // 丟進垃圾桶的資料庫，它的資料列也不會出現
    let upd = {
        let d = new_doc();
        let state = ws.load_doc(WORKSPACE_DOC).unwrap();
        d.transact_mut().apply_update(yrs::Update::decode_v1(&state).unwrap()).unwrap();
        let sv = d.transact().state_vector();
        let nodes = d.get_or_insert_map(NODES);
        let mut txn = d.transact_mut();
        if let Some(yrs::Out::YMap(m)) = nodes.get(&txn, "tasks") {
            m.insert(&mut txn, "trashed", true);
        }
        drop(txn);
        d.transact().encode_state_as_update_v1(&sv)
    };
    ws.apply_update(WORKSPACE_DOC, &upd).unwrap();
    assert!(ids(&mut ws, "figma").is_empty());
}
