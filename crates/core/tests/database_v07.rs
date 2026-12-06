//! v0.7.0 的資料庫功能：person、file 欄位、相簿封面、list 函式，以及它們的匯出、匯入。

use sd_core::db::{query_view, Clock, ViewResult};
use sd_core::schema::{encode_state, new_doc, WORKSPACE_DOC};
use sd_core::transfer::{apply_import, export_workspace, plan_import};
use sd_core::{MemoryStore, Workspace};
use serde_json::{json, Value as J};
use yrs::{Any, Doc, Map, MapPrelim, Text, Transact};

const CLOCK: Clock = Clock { now_ms: 1_795_996_800_000.0, tz_offset_min: 480 };
const IMG: &str = "1111111111111111111111111111111111111111111111111111111111111111";
const PDF: &str = "2222222222222222222222222222222222222222222222222222222222222222";

fn any(v: J) -> Any {
    match v {
        J::Null => Any::Null,
        J::Bool(b) => Any::Bool(b),
        J::Number(n) => Any::from(n.as_f64().unwrap()),
        J::String(s) => Any::from(s),
        J::Array(a) => Any::from(a.into_iter().map(any).collect::<Vec<_>>()),
        J::Object(o) => Any::from(o.into_iter().map(|(k, v)| (k, any(v))).collect::<std::collections::HashMap<_, _>>()),
    }
}

fn set(doc: &Doc, root: &str, id: &str, fields: J) {
    let m = doc.get_or_insert_map(root);
    let mut txn = doc.transact_mut();
    let entry = m.insert(&mut txn, id, MapPrelim::default());
    for (k, v) in fields.as_object().unwrap() {
        entry.insert(&mut txn, k.as_str(), any(v.clone()));
    }
}

fn body(text: &str) -> Vec<u8> {
    let d = new_doc();
    d.get_or_insert_text("body").insert(&mut d.transact_mut(), 0, text);
    encode_state(&d)
}

/// 任務資料庫：負責人（person）、附件（file）；三個人員；相簿檢視。
fn fixture() -> Workspace {
    let ws_doc = new_doc();
    set(&ws_doc, "nodes", "tasks", json!({ "kind": "database", "title": "任務", "parent": "", "order": "a0", "trashed": false, "created": 0 }));
    set(&ws_doc, "people", "pa", json!({ "name": "小明", "color": "#e11d48" }));
    set(&ws_doc, "people", "pb", json!({ "name": "Amy" }));
    set(&ws_doc, "people", "pc", json!({ "name": "小華" }));

    let db = new_doc();
    set(&db, "schema", "title", json!({ "name": "名稱", "type": "title", "order": "a0" }));
    set(&db, "schema", "owner", json!({ "name": "負責人", "type": "person", "order": "a1" }));
    set(&db, "schema", "files", json!({ "name": "附件", "type": "file", "order": "a2" }));
    set(&db, "schema", "photos", json!({ "name": "照片", "type": "image", "order": "a2V" }));
    set(&db, "schema", "names", json!({ "name": "負責人名單", "type": "formula", "order": "a3",
        "formula": "join(map(prop(\"負責人\"), concat(\"@\", current)), \" \")" }));
    set(&db, "schema", "count", json!({ "name": "圖片數", "type": "formula", "order": "a4",
        "formula": "length(filter(prop(\"附件\"), contains(current, \".png\")))" }));
    set(&db, "rows", "r1", json!({ "_order": "a1", "_created": 0, "title": "設計", "owner": ["pa", "pb"],
        "files": [{ "id": IMG, "name": "草圖.png", "mime": "image/png", "size": 3 }, { "id": PDF, "name": "規格.pdf", "mime": "application/pdf", "size": 4 }] }));
    set(&db, "rows", "r2", json!({ "_order": "a2", "_created": 0, "title": "實作", "owner": ["pc", "deleted-person"] }));
    set(&db, "rows", "r3", json!({ "_order": "a3", "_created": 0, "title": "測試", "files": [{ "id": "not-a-blob", "name": "壞的" }],
        "photos": [{ "id": IMG, "name": "截圖.png", "mime": "image/png", "size": 3 }] }));
    set(&db, "views", "v", json!({ "name": "v", "type": "table", "order": "a0" }));

    let mut ws = Workspace::open(Box::new(MemoryStore::new()));
    ws.apply_update(WORKSPACE_DOC, &encode_state(&ws_doc)).unwrap();
    ws.apply_update("tasks", &encode_state(&db)).unwrap();
    ws.apply_update("r2", &body(&format!("說明\n```\n![不算](blob:{PDF})\n```\n[連結](blob:{PDF}) ![圖](blob:{IMG})"))).unwrap();
    ws
}

fn with_view(ws: &mut Workspace, fields: J) -> ViewResult {
    let state = ws.load_doc("tasks").unwrap();
    let d = new_doc();
    d.transact_mut().apply_update(yrs::updates::decoder::Decode::decode_v1(&state).unwrap()).unwrap();
    let before = yrs::ReadTxn::state_vector(&d.transact());
    let mut f = json!({ "name": "v", "type": "table", "order": "a0", "filters": [], "sorts": [], "groupBy": null, "filterMode": "and" });
    f.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
    set(&d, "views", "v", f);
    let diff = yrs::ReadTxn::encode_state_as_update_v1(&d.transact(), &before);
    ws.apply_update("tasks", &diff).unwrap();
    query_view(ws, "tasks", "v", CLOCK).unwrap()
}

fn display(r: &ViewResult, row: &str, prop: &str) -> String {
    r.computed[row][prop].display.clone()
}

#[test]
fn person_values_filter_sort_group() {
    let mut ws = fixture();
    // 顯示（formula 透過 prop() 拿到人員名稱；刪掉的人員不算）
    let r = with_view(&mut ws, json!({}));
    assert_eq!(display(&r, "r1", "names"), "@小明 @Amy");
    assert_eq!(display(&r, "r2", "names"), "@小華");

    // 篩選：用人員 ID
    let r = with_view(&mut ws, json!({ "filters": [{ "prop": "owner", "op": "contains", "value": "pa" }] }));
    assert_eq!(r.rows, vec!["r1"]);
    let r = with_view(&mut ws, json!({ "filters": [{ "prop": "owner", "op": "is_empty" }] }));
    assert_eq!(r.rows, vec!["r3"]);

    // 排序：依（第一個）人員的名稱；沒有人員的排最後
    let r = with_view(&mut ws, json!({ "sorts": [{ "prop": "owner" }] }));
    assert_eq!(r.rows, vec!["r1", "r2", "r3"]); // r1 的第一個人是小明、r2 是小華
    let r = with_view(&mut ws, json!({ "sorts": [{ "prop": "owner", "desc": true }] }));
    assert_eq!(r.rows[2], "r3");

    // 分組：每個人一組（照名稱），同一列可以在好幾組
    let r = with_view(&mut ws, json!({ "groupBy": "owner" }));
    let groups: Vec<(String, Vec<String>)> = r.groups.unwrap().into_iter().map(|g| (g.label, g.rows)).collect();
    assert_eq!(
        groups,
        vec![
            ("Amy".into(), vec!["r1".into()]),
            ("小明".into(), vec!["r1".into()]),
            ("小華".into(), vec!["r2".into()]),
            ("".into(), vec!["r3".into()]),
        ]
    );
}

#[test]
fn file_values_and_list_formulas() {
    let mut ws = fixture();
    let r = with_view(&mut ws, json!({}));
    assert_eq!(display(&r, "r1", "count"), "1");
    assert_eq!(display(&r, "r3", "count"), "0"); // 不合法的 blob ID 不算
    let r = with_view(&mut ws, json!({ "filters": [{ "prop": "files", "op": "contains", "value": "規格" }] }));
    assert_eq!(r.rows, vec!["r1"]);
    let r = with_view(&mut ws, json!({ "filters": [{ "prop": "files", "op": "is_not_empty" }] }));
    assert_eq!(r.rows, vec!["r1"]);
    // image 欄位存的格式跟 file 一樣：篩選、搜尋看檔名
    let r = with_view(&mut ws, json!({ "filters": [{ "prop": "photos", "op": "contains", "value": "截圖" }] }));
    assert_eq!(r.rows, vec!["r3"]);
    let r = with_view(&mut ws, json!({ "filters": [{ "prop": "photos", "op": "is_empty" }] }));
    assert_eq!(r.rows, vec!["r1", "r2"]);
}

#[test]
fn gallery_covers() {
    let mut ws = fixture();
    // 不是相簿、或沒有設定封面：沒有 covers
    assert!(with_view(&mut ws, json!({ "cover": "files" })).covers.is_none());
    assert!(with_view(&mut ws, json!({ "type": "gallery" })).covers.is_none());
    // file 欄位：第一個圖片檔
    let r = with_view(&mut ws, json!({ "type": "gallery", "cover": "files" }));
    assert_eq!(r.covers.unwrap(), [("r1".to_string(), IMG.to_string())].into_iter().collect());
    // image 欄位也可以當封面
    let r = with_view(&mut ws, json!({ "type": "gallery", "cover": "photos" }));
    assert_eq!(r.covers.unwrap(), [("r3".to_string(), IMG.to_string())].into_iter().collect());
    // 正文的第一張圖（程式碼區塊和一般連結不算）
    let r = with_view(&mut ws, json!({ "type": "gallery", "cover": "body" }));
    assert_eq!(r.covers.unwrap(), [("r2".to_string(), IMG.to_string())].into_iter().collect());
}

#[test]
fn export_import_keeps_people_and_files() {
    let mut ws = fixture();
    ws.put_blob(b"png", "image/png").unwrap();
    let png = sd_core::blob::blob_id(b"png");
    let doc_bytes = b"%PDF-1.4 docx-ish";
    ws.put_blob(doc_bytes, "application/vnd.openxmlformats-officedocument.wordprocessingml.document").unwrap();
    let docx = sd_core::blob::blob_id(doc_bytes);
    // 換成真的 blob
    let state = ws.load_doc("tasks").unwrap();
    let d = new_doc();
    d.transact_mut().apply_update(yrs::updates::decoder::Decode::decode_v1(&state).unwrap()).unwrap();
    let before = yrs::ReadTxn::state_vector(&d.transact());
    {
        let rows = d.get_or_insert_map("rows");
        let mut txn = d.transact_mut();
        if let Some(yrs::Out::YMap(r1)) = rows.get(&txn, "r1") {
            r1.insert(&mut txn, "files", any(json!([
                { "id": png, "name": "草圖.png", "mime": "image/png", "size": 3 },
                { "id": docx, "name": "報告.docx", "mime": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "size": doc_bytes.len() }
            ])));
        }
        if let Some(yrs::Out::YMap(r3)) = rows.get(&txn, "r3") {
            r3.insert(&mut txn, "photos", any(json!([{ "id": png, "name": "截圖.png", "mime": "image/png", "size": 3 }])));
        }
    }
    let diff = yrs::ReadTxn::encode_state_as_update_v1(&d.transact(), &before);
    ws.apply_update("tasks", &diff).unwrap();

    let mimes: std::collections::HashMap<String, String> =
        [(png.clone(), "image/png".to_string()), (docx.clone(), "application/octet-stream".to_string())].into_iter().collect();
    let bundle = export_workspace(&mut ws, &|id| mimes.get(id).cloned()).unwrap();
    let file = |p: &str| String::from_utf8(bundle.files.iter().find(|f| f.path == p).unwrap().data.clone()).unwrap();
    let row = file("任務/設計.md");
    assert!(row.contains(r#""負責人": ["小明","Amy"]"#), "{row}");
    assert!(row.contains(&format!(r#""path":"../assets/{png}.png""#)), "{row}");
    // 認不得的 MIME：用原本檔名的副檔名
    assert!(row.contains(&format!(r#""path":"../assets/{docx}.docx""#)), "{row}");
    let manifest: J = serde_json::from_str(&file(".share-doc/manifest.json")).unwrap();
    assert_eq!(manifest["version"], sd_core::transfer::MANIFEST_VERSION);
    assert_eq!(manifest["people"].as_array().unwrap().len(), 3);

    // 匯入：人員保留 ID，檔案（包含 .docx）都變回 blob
    let mut files: Vec<(String, Vec<u8>)> = bundle.files.iter().map(|f| (f.path.clone(), f.data.clone())).collect();
    // 正文裡引用的假 blob（IMG、PDF）不在儲存裡，跟 Host 一樣跳過
    for (id, path) in &bundle.assets {
        if let Some((_, data)) = ws.get_blob(id).unwrap() {
            files.push((path.clone(), data));
        }
    }
    // 手改的檔案多了一個不在清單裡的人
    let i = files.iter().position(|(p, _)| p == "任務/實作.md").unwrap();
    files[i].1 = String::from_utf8(files[i].1.clone()).unwrap().replace(r#""負責人": ["小華"]"#, r#""負責人": ["小華","新來的"]"#).into_bytes();
    let plan = plan_import(&files).unwrap();
    assert!(plan.warnings.is_empty(), "{:?}", plan.warnings);
    let mut ws2 = Workspace::open(Box::new(MemoryStore::new()));
    apply_import(&mut ws2, &plan).unwrap();
    assert_eq!(ws2.get_blob(&docx).unwrap().unwrap().0, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    let r = query_view(&mut ws2, "tasks", "v", CLOCK).unwrap();
    assert_eq!(r.computed["r1"]["names"].display, "@小明 @Amy");
    assert_eq!(r.computed["r2"]["names"].display, "@小華 @新來的");
    assert_eq!(r.computed["r1"]["count"].display, "1");
    // image 欄位跟 file 一樣匯出成檔案、匯入變回 blob
    assert!(file("任務/測試.md").contains(&format!(r#""照片": [{{"mime":"image/png","name":"截圖.png","path":"../assets/{png}.png"}}]"#)), "{}", file("任務/測試.md"));
    let r = with_view(&mut ws2, json!({ "type": "gallery", "cover": "photos" }));
    assert_eq!(r.covers.unwrap(), [("r3".to_string(), png.clone())].into_iter().collect());
    let people = sd_core::db::model::read_people(ws2.doc(WORKSPACE_DOC).unwrap());
    assert!(people.iter().any(|p| p.id == "pa" && p.name == "小明" && p.color == "#e11d48"));
    assert_eq!(people.len(), 4);
}
