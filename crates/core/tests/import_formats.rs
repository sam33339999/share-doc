//! 匯入 Notion 的匯出（Markdown & CSV）和 Obsidian vault。

use std::collections::BTreeMap;

use sd_core::blob::blob_id;
use sd_core::db::model::any_to_json;
use sd_core::schema::{note_body, read_nodes, NodeKind, NOTE_PROPS, WORKSPACE_DOC};
use sd_core::transfer::{apply_import, export_workspace, parse_frontmatter, plan_import, MANIFEST_PATH};
use sd_core::{MemoryStore, Workspace};
use serde_json::{json, Value as J};
use yrs::{Map, Out, Transact};

const PNG: &[u8] = &[0x89, b'P', b'N', b'G', 9, 9, 9];

fn import(files: Vec<(&str, &[u8])>) -> (Workspace, Vec<String>) {
    let input: Vec<(String, Vec<u8>)> = files.into_iter().map(|(p, d)| (p.to_string(), d.to_vec())).collect();
    let plan = plan_import(&input).unwrap();
    let warnings = plan.warnings.clone();
    let mut ws = Workspace::open(Box::new(MemoryStore::new()));
    apply_import(&mut ws, &plan).unwrap();
    (ws, warnings)
}

fn export(ws: &mut Workspace) -> BTreeMap<String, String> {
    let mime_of = |_: &str| Some("image/png".to_string());
    let bundle = export_workspace(ws, &mime_of).unwrap();
    bundle.files.into_iter().map(|f| (f.path, String::from_utf8_lossy(&f.data).into_owned())).collect()
}

fn fm(text: &str) -> BTreeMap<String, J> {
    parse_frontmatter(text).0.into_iter().collect()
}

const WIKI: &str = "0123456789abcdef0123456789abcd01";
const SUB: &str = "0123456789abcdef0123456789abcd02";
const TASKS: &str = "0123456789abcdef0123456789abcd03";
const PEOPLE: &str = "0123456789abcdef0123456789abcd04";
const R_DESIGN: &str = "0123456789abcdef0123456789abcd05";
const R_BUILD: &str = "0123456789abcdef0123456789abcd06";
const R_MING: &str = "0123456789abcdef0123456789abcd07";
const CHILD: &str = "0123456789abcdef0123456789abcd08";

#[test]
fn notion_export() {
    let wiki = format!(
        "# Wiki 首頁\n\n看 [任務](Wiki%20{WIKI}/%E4%BB%BB%E5%8B%99%20{TASKS}.csv) 和 [設計](Wiki%20{WIKI}/任務%20{TASKS}/設計%20{R_DESIGN}.md)\n\n\
         ![image.png](Wiki%20{WIKI}/image.png)\n\n<aside>\n💡 提示\n\n</aside>\n\n[子頁](Wiki%20{WIKI}/子頁%20{SUB}.md) [外部](https://www.notion.so/ws/Sub-{SUB}?pvs=4) `[程式](x.md)`"
    );
    let csv = format!(
        "\u{feff}Name,Status,Tags,Due,Done,Points,負責人,Link,Notes\n\
         設計,Done,\"前端, 後端\",\"December 3, 2026\",Yes,3,小明 (../人員%20{PEOPLE}/小明%20{R_MING}.md),https://a.b,第一\n\
         實作,Doing,前端,\"December 5, 2026 → December 6, 2026\",No,\"1,005\",,,\"多行\n文字\"\n\
         只在 CSV,,,,,,,,\n"
    );
    let files: Vec<(String, Vec<u8>)> = vec![
        (format!("Wiki {WIKI}.md"), wiki.into_bytes()),
        (format!("Wiki {WIKI}/image.png"), PNG.to_vec()),
        (format!("Wiki {WIKI}/子頁 {SUB}.md"), "# 子頁\n\n內容".into()),
        // 目前檢視的 CSV（少一列）和 _all.csv：用 _all
        (format!("Wiki {WIKI}/任務 {TASKS}.csv"), "Name\n設計\n".into()),
        (format!("Wiki {WIKI}/任務 {TASKS}_all.csv"), csv.into_bytes()),
        (format!("Wiki {WIKI}/任務 {TASKS}/設計 {R_DESIGN}.md"), "# 設計\n\nStatus: Done\nTags: 前端, 後端\n\n設計的正文".into()),
        (format!("Wiki {WIKI}/任務 {TASKS}/實作 {R_BUILD}.md"), "# 實作\n\nStatus: Doing\n".into()),
        // 資料列底下的子頁面
        (format!("Wiki {WIKI}/任務 {TASKS}/設計 {R_DESIGN}/草稿 {CHILD}.md"), format!("# 草稿\n\n回到 [設計](../設計%20{R_DESIGN}.md)").into_bytes()),
        (format!("人員 {PEOPLE}.csv"), "Name\n小明\n".into()),
        (format!("人員 {PEOPLE}/小明 {R_MING}.md"), "# 小明\n".into()),
    ];
    let input: Vec<(&str, &[u8])> = files.iter().map(|(p, d)| (p.as_str(), d.as_slice())).collect();
    let (mut ws, warnings) = import(input);
    assert!(warnings.is_empty(), "{warnings:?}");

    let nodes = read_nodes(ws.doc(WORKSPACE_DOC).unwrap());
    // 有子頁面的頁面：筆記和同名的資料夾並排（跟 Notion 的匯出一樣）
    let kinds: Vec<(String, NodeKind)> = nodes.iter().map(|n| (n.title.clone(), n.kind)).collect();
    for (title, kind) in [
        ("Wiki 首頁", NodeKind::Note),
        ("Wiki 首頁", NodeKind::Folder),
        ("任務", NodeKind::Database),
        ("人員", NodeKind::Database),
        ("子頁", NodeKind::Note),
        ("任務（子頁面）", NodeKind::Folder),
    ] {
        assert!(kinds.contains(&(title.to_string(), kind)), "缺少 {title} {kind:?}：{kinds:?}");
    }

    let out = export(&mut ws);
    let img = blob_id(PNG);
    assert_eq!(
        out["Wiki 首頁.md"],
        format!("看 [[任務]] 和 [[任務/設計]]\n\n![image.png](assets/{img}.png)\n\n> 💡 提示\n>\n\n[[子頁]] [[子頁|外部]] `[程式](x.md)`")
    );
    assert_eq!(out["Wiki 首頁/子頁.md"], "內容");
    assert_eq!(out["Wiki 首頁/任務（子頁面）/設計/草稿.md"], "回到 [[任務/設計]]");

    let schema: J = serde_json::from_str(&out["Wiki 首頁/任務/_database.yaml"]).unwrap();
    let types: BTreeMap<String, String> =
        schema["props"].as_array().unwrap().iter().map(|p| (p["name"].as_str().unwrap().to_string(), p["type"].as_str().unwrap().to_string())).collect();
    assert_eq!(
        types,
        [("Name", "title"), ("Status", "select"), ("Tags", "multi_select"), ("Due", "date"), ("Done", "checkbox"), ("Points", "number"), ("負責人", "relation"), ("Link", "url"), ("Notes", "text")]
            .into_iter()
            .map(|(a, b)| (a.to_string(), b.to_string()))
            .collect()
    );

    let design = &out["Wiki 首頁/任務/設計.md"];
    let f = fm(design);
    assert_eq!(f["Status"], json!("Done"));
    assert_eq!(f["Tags"], json!(["前端", "後端"]));
    assert_eq!(f["Due"], json!("2026-12-03"));
    assert_eq!(f["Done"], json!(true));
    assert_eq!(f["Points"], json!(3.0));
    assert_eq!(f["負責人"], json!(["[[小明]]"]));
    assert_eq!(f["Link"], json!("https://a.b"));
    assert_eq!(parse_frontmatter(design).1, "設計的正文");
    let build = fm(&out["Wiki 首頁/任務/實作.md"]);
    assert_eq!(build["Due"], json!("2026-12-05"));
    assert_eq!(build["Points"], json!(1005.0));
    assert_eq!(build["Notes"], json!("多行\n文字"));
    assert!(!build.contains_key("Done"));
    assert!(out.contains_key("Wiki 首頁/任務/只在 CSV.md"), "CSV 裡沒有對應 .md 的列也要匯入");

    // 列的順序跟 CSV 一樣（不是依檔名）
    let manifest: J = serde_json::from_str(&out[MANIFEST_PATH]).unwrap();
    let db = manifest["nodes"].as_array().unwrap().iter().find(|n| n["path"] == "Wiki 首頁/任務").unwrap();
    let mut rows: Vec<(String, String)> = db["rows"].as_array().unwrap().iter().map(|r| (r["order"].as_str().unwrap().into(), r["path"].as_str().unwrap().into())).collect();
    rows.sort();
    assert_eq!(rows.into_iter().map(|r| r.1).collect::<Vec<_>>(), ["設計.md", "實作.md", "只在 CSV.md"]);
}

#[test]
fn obsidian_vault() {
    let note = "---\ntags:\n  - 週會\n  - 專案\naliases: [會議記錄]\nsummary: |\n  第一行\n  第二行\n---\n\n\
                ![[圖 1.png|200]] 看 [[深層/文件|文件]] ==重點==\n[首頁](../%E9%A6%96%E9%A0%81.md) ![[不存在.png]]\n```\n==程式==\n```";
    let (mut ws, warnings) = import(vec![
        ("筆記/會議.md", note.as_bytes()),
        ("筆記/深層/文件.md", b"x"),
        ("首頁.md", b"y"),
        ("附件/圖 1.png", PNG),
        (".obsidian/app.json", b"{}"),
    ]);
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    let nodes = read_nodes(ws.doc(WORKSPACE_DOC).unwrap());
    let id = nodes.iter().find(|n| n.title == "會議").unwrap().id.clone();
    let doc = ws.doc(&id).unwrap();
    assert_eq!(
        note_body(doc),
        format!("![圖 1.png|200](blob:{}) 看 [[文件|文件]] <mark>重點</mark>\n[[首頁]] ![[不存在.png]]\n```\n==程式==\n```", blob_id(PNG))
    );
    let props = doc.get_or_insert_map(NOTE_PROPS);
    let txn = doc.transact();
    let get = |k: &str| match props.get(&txn, k) {
        Some(Out::Any(a)) => any_to_json(&a),
        other => panic!("{k}: {other:?}"),
    };
    assert_eq!(get("tags"), json!(["週會", "專案"]));
    assert_eq!(get("aliases"), json!(["會議記錄"]));
    assert_eq!(get("summary"), json!("第一行\n第二行"));
}
