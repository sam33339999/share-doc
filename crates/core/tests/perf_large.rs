//! 大型工作區的效能（roadmap 第 10 項）：10,000 篇筆記 + 20 個資料庫 × 250 列。
//! 平常不跑：`cargo test -p sd-core --release --test perf_large -- --ignored --nocapture`。
//! 只印出時間、檢查上限寬鬆的預算（CI 機器慢，預算是「明顯壞掉」的門檻，不是目標）。

use std::time::{Duration, Instant};

use sd_core::schema::{encode_state, insert_node, new_doc, NodeInfo, NodeKind, NODES, NOTE_BODY, WORKSPACE_DOC};
use sd_core::transfer::{apply_import, export_workspace, plan_import};
use sd_core::{MemoryStore, Workspace};
use yrs::{Map, MapPrelim, Text, Transact};

const NOTES: usize = 10_000;
const FOLDERS: usize = 100;
const DBS: usize = 20;
const ROWS: usize = 250;

fn body(i: usize) -> String {
    let mut s = format!("# 筆記 {i}\n\n");
    for p in 0..8 {
        s.push_str(&format!(
            "第 {p} 段：今天討論了專案的進度和預算，Project milestone {i}-{p} 需要再確認。連到 [[筆記 {}]] 和 [[筆記 {}]]。\n\n",
            (i * 7 + p) % NOTES,
            (i * 13 + p) % NOTES
        ));
    }
    if i % 10 == 0 {
        s.push_str(&format!("- [ ] 追蹤 {i} @小明\n- [x] 已完成\n"));
    }
    s
}

fn build() -> Workspace {
    let mut ws = Workspace::open(Box::new(MemoryStore::new()));
    let tree = new_doc();
    {
        let nodes = tree.get_or_insert_map(NODES);
        let mut txn = tree.transact_mut();
        let node = |id: String, kind, title: String, parent: String, order: String| NodeInfo { id, kind, title, parent, order, trashed: false };
        for f in 0..FOLDERS {
            insert_node(&mut txn, &nodes, &node(format!("f{f}"), NodeKind::Folder, format!("資料夾 {f}"), String::new(), format!("a{f:04}")));
        }
        for i in 0..NOTES {
            insert_node(&mut txn, &nodes, &node(format!("n{i}"), NodeKind::Note, format!("筆記 {i}"), format!("f{}", i % FOLDERS), format!("a{i:05}")));
        }
        for d in 0..DBS {
            insert_node(&mut txn, &nodes, &node(format!("db{d}"), NodeKind::Database, format!("資料庫 {d}"), String::new(), format!("b{d:03}")));
        }
    }
    ws.apply_update(WORKSPACE_DOC, &encode_state(&tree)).unwrap();
    for i in 0..NOTES {
        let d = new_doc();
        d.get_or_insert_text(NOTE_BODY).insert(&mut d.transact_mut(), 0, &body(i));
        ws.apply_update(&format!("n{i}"), &encode_state(&d)).unwrap();
    }
    for db in 0..DBS {
        let d = new_doc();
        let (schema, rows) = (d.get_or_insert_map("schema"), d.get_or_insert_map("rows"));
        {
            let mut txn = d.transact_mut();
            for (id, name, ty) in [("title", "名稱", "title"), ("due", "到期", "date"), ("done", "完成", "checkbox"), ("note", "備註", "text")] {
                let m = schema.insert(&mut txn, id, MapPrelim::default());
                m.insert(&mut txn, "name", name);
                m.insert(&mut txn, "type", ty);
                m.insert(&mut txn, "order", format!("a{id}"));
            }
            for r in 0..ROWS {
                let m = rows.insert(&mut txn, format!("db{db}r{r}"), MapPrelim::default());
                m.insert(&mut txn, "_order", format!("a{r:04}"));
                m.insert(&mut txn, "_created", 0.0);
                m.insert(&mut txn, "title", format!("任務 {db}-{r}"));
                m.insert(&mut txn, "due", format!("2026-12-{:02}", r % 28 + 1));
                m.insert(&mut txn, "done", r % 3 == 0);
                m.insert(&mut txn, "note", "預算和時程要再確認");
            }
        }
        ws.apply_update(&format!("db{db}"), &encode_state(&d)).unwrap();
        for r in (0..ROWS).step_by(5) {
            let b = new_doc();
            b.get_or_insert_text(NOTE_BODY).insert(&mut b.transact_mut(), 0, &format!("資料列正文 [[筆記 {r}]]\n- [ ] 子任務 {r}"));
            ws.apply_update(&format!("db{db}r{r}"), &encode_state(&b)).unwrap();
        }
    }
    ws
}

fn time<T>(label: &str, budget_ms: u64, f: impl FnOnce() -> T) -> T {
    let t = Instant::now();
    let out = f();
    let took = t.elapsed();
    println!("{label:<36} {:>8.1} ms", took.as_secs_f64() * 1000.0);
    assert!(took < Duration::from_millis(budget_ms), "{label} 花了 {took:?}，超過 {budget_ms} ms");
    out
}

#[test]
#[ignore]
fn large_workspace() {
    let mut ws = time("建立工作區（測試資料）", 60_000, build);
    time("第一次搜尋（建立索引）", 20_000, || ws.search("預算", 50).unwrap());
    time("搜尋：中文", 500, || ws.search("專案 進度", 50).unwrap());
    time("搜尋：英文前綴", 500, || ws.search("mile", 50).unwrap());
    time("搜尋：一整句", 500, || ws.search("上個月專案的預算進度放在哪裡", 50).unwrap());
    let bl = time("反向連結", 500, || ws.backlinks("筆記 42").unwrap());
    assert!(!bl.is_empty());
    let tasks = time("我的任務（正文待辦）", 500, || ws.open_tasks(10_000).unwrap());
    assert_eq!(tasks.len(), NOTES / 10 + DBS * ROWS / 5);

    // 改一篇正文、改檔案樹（改名）之後的增量更新
    let d = new_doc();
    d.get_or_insert_text(NOTE_BODY).insert(&mut d.transact_mut(), 0, "新增的一段 獨一無二的字");
    ws.apply_update("n5", &encode_state(&d)).unwrap();
    time("改一篇正文後搜尋", 500, || ws.search("獨一無二", 10).unwrap());
    let t = new_doc();
    {
        let nodes = t.get_or_insert_map(NODES);
        let mut txn = t.transact_mut();
        insert_node(&mut txn, &nodes, &NodeInfo { id: "new".into(), kind: NodeKind::Note, title: "新筆記".into(), parent: String::new(), order: "z".into(), trashed: false });
    }
    ws.apply_update(WORKSPACE_DOC, &encode_state(&t)).unwrap();
    time("改檔案樹後搜尋", 1_000, || ws.search("新筆記", 10).unwrap());
    time("存索引快照", 5_000, || ws.search_index_snapshot().unwrap());

    let bundle = time("匯出", 30_000, || export_workspace(&mut ws, &|_| None).unwrap());
    println!("  匯出 {} 個檔案", bundle.files.len());
    let files: Vec<(String, Vec<u8>)> = bundle.files.into_iter().map(|f| (f.path, f.data)).collect();
    let plan = time("匯入：建立計畫", 30_000, || plan_import(&files).unwrap());
    let mut fresh = Workspace::open(Box::new(MemoryStore::new()));
    time("匯入：寫進工作區", 30_000, || apply_import(&mut fresh, &plan).unwrap());
}
