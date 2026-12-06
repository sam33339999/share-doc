//! 匯出 → 匯入 → 再匯出，內容必須完全相同（序列化來回測試），也測試匯入一般的 Markdown 資料夾。

use std::collections::BTreeMap;

use sd_core::blob::blob_id;
use sd_core::labels::{insert_label, read_labels, read_node_labels, set_node_labels, LabelDef, LABELS};
use sd_core::schema::{encode_state, insert_node, new_doc, read_nodes, NodeInfo, NodeKind, NODES, NOTE_BODY, NOTE_PROPS, WORKSPACE_DOC};
use sd_core::transfer::{apply_import, export_workspace, parse_frontmatter, plan_import, sanitize, MANIFEST_PATH};
use sd_core::{MemoryStore, Workspace};
use serde_json::json;
use yrs::{Map, MapPrelim, Text, Transact};

const PNG: &[u8] = &[0x89, b'P', b'N', b'G', 1, 2, 3];

fn build() -> Workspace {
    let mut ws = Workspace::open(Box::new(MemoryStore::new()));
    let img = ws.put_blob(PNG, "image/png").unwrap();
    let tree = new_doc();
    {
        let nodes = tree.get_or_insert_map(NODES);
        let mut txn = tree.transact_mut();
        let mk = |id: &str, kind, title: &str, parent: &str, order: &str, trashed| NodeInfo { id: id.into(), kind, title: title.into(), parent: parent.into(), order: order.into(), trashed };
        for n in [
            mk("f1", NodeKind::Folder, "專案", "", "a0", false),
            mk("n1", NodeKind::Note, "會議記錄", "f1", "a0", false),
            mk("n2", NodeKind::Note, "會議記錄", "f1", "a1", false), // 同名
            mk("n3", NodeKind::Note, "a/b: 特殊?字元", "", "a1", false),
            mk("db1", NodeKind::Database, "任務", "f1", "a2", false),
            mk("db2", NodeKind::Database, "人員", "", "a2", false),
            mk("gone", NodeKind::Note, "垃圾", "", "a3", true),
            mk("h1", NodeKind::Html, "儀表板", "f1", "a3", false),
        ] {
            insert_node(&mut txn, &nodes, &n);
        }
    }
    // 標籤：n1 貼了「工作」（自動分類貼的）和一個已刪除的標籤；n3 手動貼了「生活」
    {
        let labels = tree.get_or_insert_map(LABELS);
        let nodes = tree.get_or_insert_map(NODES);
        let mut txn = tree.transact_mut();
        let mk = |id: &str, name: &str, order: &str, auto| LabelDef { id: id.into(), name: name.into(), description: format!("{name}相關"), color: "blue".into(), order: order.into(), auto };
        insert_label(&mut txn, &labels, &mk("l1", "工作", "000001", true));
        insert_label(&mut txn, &labels, &mk("l2", "生活", "000002", false));
        let tags = |v: &[(&str, &str)]| v.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect::<BTreeMap<_, _>>();
        set_node_labels(&mut txn, &nodes, "n1", &tags(&[("l1", "auto"), ("deleted", "user")]));
        set_node_labels(&mut txn, &nodes, "n3", &tags(&[("l2", "user")]));
    }
    ws.apply_update(WORKSPACE_DOC, &encode_state(&tree)).unwrap();

    let note = |ws: &mut Workspace, id: &str, body: &str, props: &[(&str, &str)]| {
        let d = new_doc();
        {
            let t = d.get_or_insert_text(NOTE_BODY);
            let p = d.get_or_insert_map(NOTE_PROPS);
            let mut txn = d.transact_mut();
            t.insert(&mut txn, 0, body);
            for (k, v) in props {
                p.insert(&mut txn, *k, *v);
            }
        }
        if id == "n1" {
            add_thread(&d, "t1", "標題", 2, 4);
        }
        ws.apply_update(id, &encode_state(&d)).unwrap();
    };
    note(&mut ws, "n1", &format!("# 標題\n\n![截圖](blob:{})\n\n[[任務]]", img.id), &[("tag", "週會")]);
    note(&mut ws, "n2", "第二篇", &[]);
    note(&mut ws, "n3", "特殊字元", &[]);
    note(&mut ws, "gone", "不應該被匯出", &[]);
    note(&mut ws, "h1", "<!doctype html>\n<h1>儀表板</h1>\n<script>document.title = 'x'</script>", &[]);

    let db = |ws: &mut Workspace, id: &str, props: serde_json::Value, rows: serde_json::Value| {
        let d = new_doc();
        let (schema, rows_map, views) = (d.get_or_insert_map("schema"), d.get_or_insert_map("rows"), d.get_or_insert_map("views"));
        {
            let mut txn = d.transact_mut();
            for (r, list) in [(&schema, &props), (&rows_map, &rows)] {
                for (k, v) in list.as_object().unwrap() {
                    let m = r.insert(&mut txn, k.as_str(), MapPrelim::default());
                    for (f, val) in v.as_object().unwrap() {
                        m.insert(&mut txn, f.as_str(), sd_any(val));
                    }
                }
            }
            let v = views.insert(&mut txn, "default", MapPrelim::default());
            v.insert(&mut txn, "name", "表格");
            v.insert(&mut txn, "type", "table");
            v.insert(&mut txn, "order", "a0");
        }
        ws.apply_update(id, &encode_state(&d)).unwrap();
    };
    db(&mut ws, "db2", json!({ "title": { "name": "名字", "type": "title", "order": "a0" } }), json!({
        "u1": { "_order": "a0", "_created": 0, "title": "小明" },
        "u2": { "_order": "a1", "_created": 0, "title": "小華" }
    }));
    db(&mut ws, "db1", json!({
        "title": { "name": "名稱", "type": "title", "order": "a0" },
        "st": { "name": "狀態", "type": "select", "order": "a1", "options": [{ "id": "o1", "name": "進行中", "color": "blue" }] },
        "tags": { "name": "標籤", "type": "multi_select", "order": "a2", "options": [{ "id": "x", "name": "前端", "color": "red" }, { "id": "y", "name": "後端", "color": "green" }] },
        "n": { "name": "工時", "type": "number", "order": "a3" },
        "ok": { "name": "完成", "type": "checkbox", "order": "a4" },
        "due": { "name": "到期", "type": "date", "order": "a5" },
        "who": { "name": "負責人", "type": "relation", "order": "a6", "target": "db2" },
        "f": { "name": "兩倍", "type": "formula", "order": "a7", "formula": "prop(\"工時\") * 2" }
    }), json!({
        "r1": { "_order": "a0", "_created": 0, "title": "設計", "st": "o1", "tags": ["x", "y"], "n": 3, "ok": true, "due": "2026-12-01", "who": ["u2"] },
        "r2": { "_order": "a1", "_created": 0, "title": "設計" }
    }));
    let body = new_doc();
    body.get_or_insert_text(NOTE_BODY).insert(&mut body.transact_mut(), 0, &format!("資料列正文 ![](blob:{})", img.id));
    add_thread(&body, "t2", "正文", 3, 5);
    ws.apply_update("r1", &encode_state(&body)).unwrap();
    ws
}

/// 跟 packages/model/src/comments.ts 的 addThread 一樣的格式。
fn add_thread(d: &yrs::Doc, id: &str, quote: &str, from: u32, to: u32) {
    use yrs::updates::encoder::Encode;
    use yrs::{ArrayPrelim, Assoc, IndexedSequence};
    let text = d.get_or_insert_text(NOTE_BODY);
    let comments = d.get_or_insert_map("comments");
    let mut txn = d.transact_mut();
    let pos = |txn: &yrs::TransactionMut, i, assoc| yrs::Any::Buffer(text.sticky_index(txn, i, assoc).unwrap().encode_v1().into());
    let (start, end) = (pos(&txn, from, Assoc::After), pos(&txn, to, Assoc::Before));
    let t = comments.insert(&mut txn, id, MapPrelim::default());
    t.insert(&mut txn, "quote", quote);
    t.insert(&mut txn, "start", start);
    t.insert(&mut txn, "end", end);
    t.insert(&mut txn, "created", 1764720000000.0);
    t.insert(&mut txn, "resolved", yrs::Any::Null);
    let msg = sd_any(&json!({ "id": format!("{id}-m"), "author": { "id": "acc1", "name": "小明" }, "text": "看一下", "at": 1764720000000.0 }));
    t.insert(&mut txn, "messages", ArrayPrelim::from(vec![msg]));
}

fn sd_any(v: &serde_json::Value) -> yrs::Any {
    match v {
        serde_json::Value::Null => yrs::Any::Null,
        serde_json::Value::Bool(b) => yrs::Any::Bool(*b),
        serde_json::Value::Number(n) => yrs::Any::from(n.as_f64().unwrap()),
        serde_json::Value::String(s) => yrs::Any::from(s.clone()),
        serde_json::Value::Array(a) => yrs::Any::from(a.iter().map(sd_any).collect::<Vec<_>>()),
        serde_json::Value::Object(o) => yrs::Any::from(o.iter().map(|(k, v)| (k.clone(), sd_any(v))).collect::<std::collections::HashMap<_, _>>()),
    }
}

fn export(ws: &mut Workspace) -> BTreeMap<String, Vec<u8>> {
    let mime_of = |_: &str| Some("image/png".to_string());
    let bundle = export_workspace(ws, &mime_of).unwrap();
    let mut out: BTreeMap<String, Vec<u8>> = bundle.files.into_iter().map(|f| (f.path, f.data)).collect();
    for (id, path) in bundle.assets {
        out.insert(path, ws.get_blob(&id).unwrap().unwrap().1);
    }
    out
}

fn s(files: &BTreeMap<String, Vec<u8>>, p: &str) -> String {
    String::from_utf8(files.get(p).unwrap_or_else(|| panic!("缺少 {p}；有：{:?}", files.keys())).clone()).unwrap()
}

#[test]
fn export_layout_and_content() {
    let mut ws = build();
    let files = export(&mut ws);
    let img = blob_id(PNG);
    let keys: Vec<&str> = files.keys().map(String::as_str).collect();
    assert!(keys.contains(&"專案/會議記錄.md"));
    assert!(keys.contains(&"專案/會議記錄 (2).md"), "同名檔案加上編號：{keys:?}");
    assert!(keys.contains(&"a／b： 特殊？字元.md"), "{keys:?}");
    assert!(keys.contains(&"專案/任務/_database.yaml"));
    assert!(keys.contains(&"專案/任務/設計.md") && keys.contains(&"專案/任務/設計 (2).md"));
    assert!(keys.contains(&format!("assets/{img}.png").as_str()));
    assert!(keys.contains(&MANIFEST_PATH));
    assert!(!keys.iter().any(|k| k.contains("垃圾")), "垃圾桶不匯出");
    assert_eq!(s(&files, "專案/儀表板.html"), "<!doctype html>\n<h1>儀表板</h1>\n<script>document.title = 'x'</script>", "HTML 頁面照原樣匯出");

    let n1 = s(&files, "專案/會議記錄.md");
    assert!(n1.starts_with("---\n\"tag\": \"週會\"\n---\n\n# 標題"), "{n1}");
    assert!(n1.contains(&format!("![截圖](../assets/{img}.png)")), "{n1}");

    let row = s(&files, "專案/任務/設計.md");
    let (fm, body) = parse_frontmatter(&row);
    let fm: BTreeMap<String, serde_json::Value> = fm.into_iter().collect();
    assert_eq!(fm["狀態"], json!("進行中"));
    assert_eq!(fm["標籤"], json!(["前端", "後端"]));
    assert_eq!(fm["工時"], json!(3.0));
    assert_eq!(fm["完成"], json!(true));
    assert_eq!(fm["到期"], json!("2026-12-01"));
    assert_eq!(fm["負責人"], json!(["[[小華]]"]));
    assert!(!fm.contains_key("兩倍"), "formula 是計算出來的，不匯出");
    assert_eq!(body, format!("資料列正文 ![](../../assets/{img}.png)"));

    let c: serde_json::Value = serde_json::from_str(&s(&files, ".share-doc/comments/n1.json")).unwrap();
    assert_eq!(c["page"], json!("專案/會議記錄.md"));
    assert_eq!(c["threads"][0]["from"], json!(2));
    assert_eq!(c["threads"][0]["to"], json!(4));
    assert_eq!(c["threads"][0]["created"], json!(1764720000000i64), "時間戳記寫成整數");
    assert_eq!(c["threads"][0]["messages"][0]["author"]["name"], json!("小明"));
    let c: serde_json::Value = serde_json::from_str(&s(&files, ".share-doc/comments/r1.json")).unwrap();
    assert_eq!(c["page"], json!("專案/任務/設計.md"), "資料列的留言也匯出");
    assert!(!files.contains_key(".share-doc/comments/n2.json"), "沒有留言的頁面不產生檔案");
}

#[test]
fn roundtrip_is_lossless() {
    let mut ws = build();
    let first = export(&mut ws);
    let input: Vec<(String, Vec<u8>)> = first.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    let plan = plan_import(&input).unwrap();
    assert_eq!((plan.notes, plan.databases, plan.rows), (4, 2, 4));
    let mut fresh = Workspace::open(Box::new(MemoryStore::new()));
    apply_import(&mut fresh, &plan).unwrap();
    let second = export(&mut fresh);
    assert_eq!(first.keys().collect::<Vec<_>>(), second.keys().collect::<Vec<_>>());
    for (k, v) in &first {
        assert_eq!(String::from_utf8_lossy(v), String::from_utf8_lossy(&second[k]), "檔案內容不同：{k}");
    }
    // ID 也保留（manifest）
    let ids: Vec<String> = read_nodes(fresh.doc(WORKSPACE_DOC).unwrap()).into_iter().map(|n| n.id).collect();
    assert!(ids.contains(&"db1".to_string()) && ids.contains(&"n1".to_string()));
    let h1 = read_nodes(fresh.doc(WORKSPACE_DOC).unwrap()).into_iter().find(|n| n.id == "h1").expect("HTML 頁面要匯回來");
    assert_eq!((h1.kind, h1.title.as_str()), (NodeKind::Html, "儀表板"));
}

#[test]
fn import_dedupes_multi_select() {
    // 手改的檔案把同一個選項寫了兩次：匯入後只留一個
    let mut ws = build();
    let mut files = export(&mut ws);
    let path = "專案/任務/設計.md".to_string();
    let row = s(&files, &path);
    let (fm, _) = parse_frontmatter(&row);
    let tags = fm.iter().find(|(k, _)| k == "標籤").map(|(_, v)| v.to_string()).unwrap();
    let edited = row.replacen(&tags, r#"["前端", "後端", "前端"]"#, 1);
    assert_ne!(edited, row, "測試前提：frontmatter 裡要找得到標籤欄位");
    files.insert(path.clone(), edited.into_bytes());

    let input: Vec<(String, Vec<u8>)> = files.into_iter().collect();
    let mut fresh = Workspace::open(Box::new(MemoryStore::new()));
    apply_import(&mut fresh, &plan_import(&input).unwrap()).unwrap();
    let again = export(&mut fresh);
    let (fm, _) = parse_frontmatter(&s(&again, &path));
    let fm: BTreeMap<String, serde_json::Value> = fm.into_iter().collect();
    assert_eq!(fm["標籤"], json!(["前端", "後端"]));
}

#[test]
fn import_relation_dedupes_and_respects_limit() {
    let mut ws = build();
    let files = export(&mut ws);
    let row_path = "專案/任務/設計.md".to_string();
    let row = s(&files, &row_path);
    let (fm, _) = parse_frontmatter(&row);
    let who = fm.iter().find(|(k, _)| k == "負責人").map(|(_, v)| v.to_string()).unwrap();
    let row = row.replacen(&who, r#"["[[小明]]", "[[小華]]", "[[小明]]"]"#, 1);

    let import = |files: &BTreeMap<String, Vec<u8>>| -> serde_json::Value {
        let input: Vec<(String, Vec<u8>)> = files.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        let mut fresh = Workspace::open(Box::new(MemoryStore::new()));
        apply_import(&mut fresh, &plan_import(&input).unwrap()).unwrap();
        let (fm, _) = parse_frontmatter(&s(&export(&mut fresh), &row_path));
        fm.into_iter().find(|(k, _)| k == "負責人").unwrap().1
    };

    // 不限筆數：重複的只留一個
    let mut edited = files.clone();
    edited.insert(row_path.clone(), row.clone().into_bytes());
    assert_eq!(import(&edited), json!(["[[小明]]", "[[小華]]"]));

    // 只能連一筆：只留第一筆
    let schema_path = "專案/任務/_database.yaml";
    let mut schema: serde_json::Value = serde_json::from_str(&s(&files, schema_path)).unwrap();
    let who_prop = schema["props"].as_array_mut().unwrap().iter_mut().find(|p| p["id"] == "who").expect("_database.yaml 裡要有 who 欄位");
    who_prop["limit"] = json!(1);
    edited.insert(schema_path.to_string(), serde_json::to_vec_pretty(&schema).unwrap());
    assert_eq!(import(&edited), json!(["[[小明]]"]));
}

#[test]
fn import_plain_markdown_folder() {
    let files = vec![
        ("筆記/日記.md".to_string(), "---\ntags: daily\n---\n\n今天 ![圖](../img/a.png) 與 [連結](https://x.y)".as_bytes().to_vec()),
        ("筆記/子資料夾/想法.md".to_string(), "沒有 frontmatter".as_bytes().to_vec()),
        ("讀我.md".to_string(), "根目錄".as_bytes().to_vec()),
        ("筆記/圖表.html".to_string(), "<p>圖表</p>".as_bytes().to_vec()),
        ("img/a.png".to_string(), PNG.to_vec()),
        (".obsidian/config".to_string(), b"{}".to_vec()),
        ("../evil.md".to_string(), b"x".to_vec()),
    ];
    let plan = plan_import(&files).unwrap();
    assert_eq!(plan.notes, 4);
    assert_eq!(plan.blobs.len(), 1);
    let mut ws = Workspace::open(Box::new(MemoryStore::new()));
    apply_import(&mut ws, &plan).unwrap();
    let nodes = read_nodes(ws.doc(WORKSPACE_DOC).unwrap());
    let titles: Vec<(String, NodeKind)> = {
        let mut v: Vec<_> = nodes.iter().map(|n| (n.title.clone(), n.kind)).collect();
        v.sort_by(|a, b| a.0.cmp(&b.0));
        v
    };
    assert_eq!(titles, vec![
        ("圖表".into(), NodeKind::Html),
        ("子資料夾".into(), NodeKind::Folder),
        ("想法".into(), NodeKind::Note),
        ("日記".into(), NodeKind::Note),
        ("筆記".into(), NodeKind::Folder),
        ("讀我".into(), NodeKind::Note),
    ]);
    let diary = nodes.iter().find(|n| n.title == "日記").unwrap();
    let body = sd_core::schema::note_body(ws.doc(&diary.id).unwrap());
    assert_eq!(body, format!("今天 ![圖](blob:{}) 與 [連結](https://x.y)", blob_id(PNG)));
    let child = nodes.iter().find(|n| n.title == "想法").unwrap();
    let parent = nodes.iter().find(|n| n.id == child.parent).unwrap();
    assert_eq!(parent.title, "子資料夾");
}

#[test]
fn sanitize_names() {
    assert_eq!(sanitize("  a/b  "), "a／b");
    assert_eq!(sanitize(".hidden"), "hidden");
    assert_eq!(sanitize(""), "未命名");
    assert_eq!(sanitize("中文 ok"), "中文 ok");
}

#[test]
fn labels_roundtrip() {
    let mut ws = build();
    let files = export(&mut ws);
    let manifest: serde_json::Value = serde_json::from_str(&s(&files, MANIFEST_PATH)).unwrap();
    assert_eq!(manifest["version"], 6);
    assert_eq!(manifest["labels"].as_array().unwrap().len(), 2);
    let n1 = manifest["nodes"].as_array().unwrap().iter().find(|n| n["id"] == "n1").unwrap();
    // 已刪除的標籤不匯出
    assert_eq!(n1["labels"], json!({ "l1": "auto" }));
    let input: Vec<(String, Vec<u8>)> = files.into_iter().collect();
    let mut fresh = Workspace::open(Box::new(MemoryStore::new()));
    apply_import(&mut fresh, &plan_import(&input).unwrap()).unwrap();
    let doc = fresh.doc(WORKSPACE_DOC).unwrap();
    let labels = read_labels(doc);
    assert_eq!(labels.iter().map(|l| (l.id.as_str(), l.name.as_str(), l.auto)).collect::<Vec<_>>(), [("l1", "工作", true), ("l2", "生活", false)]);
    assert_eq!(labels[0].description, "工作相關");
    let tags = read_node_labels(doc);
    assert_eq!(tags["n1"].get("l1").map(String::as_str), Some("auto"));
    assert_eq!(tags["n3"].get("l2").map(String::as_str), Some("user"));
}

#[test]
fn manifest_v4_without_labels_still_imports() {
    let mut ws = build();
    let mut files = export(&mut ws);
    let mut manifest: serde_json::Value = serde_json::from_str(&s(&files, MANIFEST_PATH)).unwrap();
    manifest["version"] = json!(4);
    manifest.as_object_mut().unwrap().remove("labels");
    for n in manifest["nodes"].as_array_mut().unwrap() {
        n.as_object_mut().unwrap().remove("labels");
    }
    files.insert(MANIFEST_PATH.into(), serde_json::to_vec(&manifest).unwrap());
    let input: Vec<(String, Vec<u8>)> = files.into_iter().collect();
    let mut fresh = Workspace::open(Box::new(MemoryStore::new()));
    apply_import(&mut fresh, &plan_import(&input).unwrap()).unwrap();
    assert!(read_labels(fresh.doc(WORKSPACE_DOC).unwrap()).is_empty());
    assert_eq!(read_nodes(fresh.doc(WORKSPACE_DOC).unwrap()).len(), 7);
}

/// HTML 頁面附帶的檔案（上傳的 zip）：整包匯出到 `<標題>.site/`，匯入後清單和內容都一樣。
#[test]
fn html_page_with_files_roundtrips() {
    use sd_core::transfer::read_site;
    use std::collections::HashMap;
    use yrs::Any;

    let mut ws = Workspace::open(Box::new(MemoryStore::new()));
    let js = ws.put_blob(b"export const n = 1", "text/javascript").unwrap();
    let png = ws.put_blob(PNG, "image/png").unwrap();
    let tree = new_doc();
    {
        let nodes = tree.get_or_insert_map(NODES);
        let mut txn = tree.transact_mut();
        insert_node(&mut txn, &nodes, &NodeInfo { id: "h1".into(), kind: NodeKind::Html, title: "展示".into(), parent: "".into(), order: "a0".into(), trashed: false });
    }
    ws.apply_update(WORKSPACE_DOC, &encode_state(&tree)).unwrap();
    let page = new_doc();
    {
        let file = |id: &str, mime: &str, size: f64| Any::from(HashMap::from([("id".to_string(), Any::from(id)), ("mime".to_string(), Any::from(mime)), ("size".to_string(), Any::from(size))]));
        let files = HashMap::from([
            ("js/app.js".to_string(), file(&js.id, "text/javascript", 18.0)),
            ("img/a.png".to_string(), file(&png.id, "image/png", 7.0)),
            // 同一個 blob 放在兩個路徑；跑到外面的路徑不要
            ("img/b.png".to_string(), file(&png.id, "image/png", 7.0)),
            ("../evil.js".to_string(), file(&js.id, "text/javascript", 18.0)),
        ]);
        let site = page.get_or_insert_map("site");
        let body = page.get_or_insert_text(NOTE_BODY);
        let mut txn = page.transact_mut();
        body.insert(&mut txn, 0, "<script type=module src=js/app.js></script>");
        site.insert(&mut txn, "bundle", Any::from(HashMap::from([("entry".to_string(), Any::from("dist/index.html")), ("files".to_string(), Any::from(files))])));
    }
    ws.apply_update("h1", &encode_state(&page)).unwrap();

    let first = export(&mut ws);
    assert_eq!(String::from_utf8_lossy(&first["展示.site/dist/index.html"]), "<script type=module src=js/app.js></script>");
    assert_eq!(first["展示.site/js/app.js"], b"export const n = 1");
    assert_eq!(first["展示.site/img/a.png"], PNG);
    assert_eq!(first["展示.site/img/b.png"], PNG);
    assert!(!first.contains_key("展示.html"), "附帶檔案的頁面只匯出到 .site 資料夾");
    assert!(!first.keys().any(|k| k.contains("evil")));
    let manifest: serde_json::Value = serde_json::from_slice(&first[MANIFEST_PATH]).unwrap();
    assert_eq!(manifest["version"], json!(6));
    assert_eq!(manifest["nodes"][0]["site"], json!({ "dir": "展示.site", "entry": "dist/index.html", "files": { "img/a.png": "image/png", "img/b.png": "image/png", "js/app.js": "text/javascript" } }));

    let input: Vec<(String, Vec<u8>)> = first.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    let mut fresh = Workspace::open(Box::new(MemoryStore::new()));
    apply_import(&mut fresh, &plan_import(&input).unwrap()).unwrap();
    let (entry, files) = read_site(fresh.doc("h1").unwrap()).unwrap();
    assert_eq!(entry, "dist/index.html");
    assert_eq!(files, vec![
        ("img/a.png".to_string(), png.id.clone(), "image/png".to_string()),
        ("img/b.png".to_string(), png.id.clone(), "image/png".to_string()),
        ("js/app.js".to_string(), js.id.clone(), "text/javascript".to_string()),
    ]);
    assert!(fresh.has_blob(&js.id).unwrap() && fresh.has_blob(&png.id).unwrap());
    assert_eq!(first, export(&mut fresh));
}
