//! 搜尋索引存起來：下次開啟時只重建上次存了之後改過的文件，結果要跟全部重建一樣。

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use sd_core::schema::{encode_state, insert_node, new_doc, NodeInfo, NodeKind, NODES, NOTE_BODY, WORKSPACE_DOC};
use sd_core::{MemoryStore, NullStore, Result, Store, Workspace};
use yrs::updates::decoder::Decode;
use yrs::{Map, MapPrelim, ReadTxn, Text, Transact};

/// 好幾個 Workspace 共用的儲存層（模擬關掉 App 再打開），順便記錄讀了哪些文件。
#[derive(Clone)]
struct Shared {
    inner: Arc<Mutex<MemoryStore>>,
    loads: Arc<Mutex<Vec<String>>>,
    saves: Arc<AtomicUsize>,
}

impl Shared {
    fn new(store: MemoryStore) -> Self {
        Self { inner: Arc::new(Mutex::new(store)), loads: Default::default(), saves: Default::default() }
    }
    fn open(&self) -> Workspace {
        self.loads.lock().unwrap().clear();
        Workspace::open(Box::new(self.clone()))
    }
    fn loaded(&self) -> Vec<String> {
        let mut v = self.loads.lock().unwrap().clone();
        v.sort();
        v.dedup();
        v
    }
}

impl Store for Shared {
    fn load_doc(&self, doc_id: &str) -> Result<Vec<Vec<u8>>> {
        self.loads.lock().unwrap().push(doc_id.to_string());
        self.inner.lock().unwrap().load_doc(doc_id)
    }
    fn append_update(&mut self, doc_id: &str, update: &[u8]) -> Result<u64> {
        self.inner.lock().unwrap().append_update(doc_id, update)
    }
    fn write_snapshot(&mut self, doc_id: &str, state: &[u8]) -> Result<()> {
        self.inner.lock().unwrap().write_snapshot(doc_id, state)
    }
    fn list_docs(&self) -> Result<Vec<String>> {
        self.inner.lock().unwrap().list_docs()
    }
    fn put_blob(&mut self, id: &str, mime: &str, data: &[u8]) -> Result<()> {
        self.inner.lock().unwrap().put_blob(id, mime, data)
    }
    fn get_blob(&self, id: &str) -> Result<Option<(String, Vec<u8>)>> {
        self.inner.lock().unwrap().get_blob(id)
    }
    fn has_blob(&self, id: &str) -> Result<bool> {
        self.inner.lock().unwrap().has_blob(id)
    }
    fn list_blobs(&self) -> Result<Vec<String>> {
        self.inner.lock().unwrap().list_blobs()
    }
    fn delete_blob(&mut self, id: &str) -> Result<u64> {
        self.inner.lock().unwrap().delete_blob(id)
    }
    fn blob_orphans(&self) -> Result<Vec<(String, i64)>> {
        self.inner.lock().unwrap().blob_orphans()
    }
    fn set_blob_orphan(&mut self, id: &str, since: Option<i64>) -> Result<()> {
        self.inner.lock().unwrap().set_blob_orphan(id, since)
    }
    fn doc_revisions(&self) -> Result<Option<HashMap<String, u64>>> {
        self.inner.lock().unwrap().doc_revisions()
    }
    fn load_search_index(&self) -> Result<Option<Vec<u8>>> {
        self.inner.lock().unwrap().load_search_index()
    }
    fn save_search_index(&mut self, data: &[u8]) -> Result<()> {
        self.saves.fetch_add(1, Ordering::SeqCst);
        self.inner.lock().unwrap().save_search_index(data)
    }
}

fn node(id: &str, kind: NodeKind, title: &str) -> NodeInfo {
    NodeInfo { id: id.into(), kind, title: title.into(), parent: "".into(), order: "a".into(), trashed: false }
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

fn set_title(ws: &mut Workspace, id: &str, title: &str) {
    edit(ws, WORKSPACE_DOC, |d| {
        let nodes = d.get_or_insert_map(NODES);
        let mut txn = d.transact_mut();
        if let Some(yrs::Out::YMap(m)) = nodes.get(&txn, id) {
            m.insert(&mut txn, "title", title);
        }
    });
}

fn set_row_title(ws: &mut Workspace, db: &str, row: &str, title: &str) {
    edit(ws, db, |d| {
        let rows = d.get_or_insert_map("rows");
        let mut txn = d.transact_mut();
        if let Some(yrs::Out::YMap(r)) = rows.get(&txn, row) {
            r.insert(&mut txn, "title", title);
        }
    });
}

fn fill(ws: &mut Workspace) {
    let tree = new_doc();
    {
        let nodes = tree.get_or_insert_map(NODES);
        let mut txn = tree.transact_mut();
        for n in [node("a", NodeKind::Note, "會議記錄"), node("b", NodeKind::Note, "購物清單"), node("db", NodeKind::Database, "任務")] {
            insert_node(&mut txn, &nodes, &n);
        }
    }
    ws.apply_update(WORKSPACE_DOC, &encode_state(&tree)).unwrap();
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
    set_body(ws, "a", "今天討論了資料庫的設計");
    set_body(ws, "b", "牛奶、雞蛋");
    set_body(ws, "r1", "列的正文有蘋果");
}

fn ids(ws: &mut Workspace, q: &str) -> Vec<String> {
    let mut v: Vec<String> = ws.search(q, 10).unwrap().into_iter().map(|h| h.id).collect();
    v.sort();
    v
}

fn titles(ws: &mut Workspace, q: &str) -> Vec<String> {
    ws.search(q, 10).unwrap().into_iter().map(|h| h.title).collect()
}

/// 桌面版（有修改計數）：重新開啟後沒有改過的文件不用讀出來。
#[test]
fn reopen_without_reading_unchanged_docs() {
    let s = Shared::new(MemoryStore::with_revisions());
    let mut ws = s.open();
    fill(&mut ws);
    assert!(!ws.save_search_index().unwrap(), "還沒用過搜尋就不存");
    assert_eq!(ids(&mut ws, "資料庫"), vec!["a"]);
    assert!(ws.save_search_index().unwrap());
    assert!(!ws.save_search_index().unwrap(), "沒有變就不再存一次");
    drop(ws);

    let mut ws = s.open();
    assert_eq!(ids(&mut ws, "資料庫"), vec!["a"]);
    assert_eq!(ids(&mut ws, "蘋果"), vec!["r1"]);
    assert_eq!(ids(&mut ws, "任務"), vec!["db"]);
    // 只讀檔案樹（判斷垃圾桶），正文和資料庫都不用讀
    assert_eq!(s.loaded(), vec![WORKSPACE_DOC.to_string()]);
    assert!(!ws.save_search_index().unwrap(), "載入之後沒有變就不用再存");
}

/// 存了索引之後才改的內容（沒有再存就關掉）：下次開啟要找得到新的、找不到舊的。
#[test]
fn changes_after_save_are_picked_up() {
    let s = Shared::new(MemoryStore::with_revisions());
    let mut ws = s.open();
    fill(&mut ws);
    ids(&mut ws, "x");
    ws.save_search_index().unwrap();
    set_body(&mut ws, "b", "改成咖啡豆");
    set_title(&mut ws, "a", "週會");
    set_row_title(&mut ws, "db", "r1", "寫測試");
    drop(ws);

    let mut ws = s.open();
    assert!(ids(&mut ws, "牛奶").is_empty());
    assert_eq!(ids(&mut ws, "咖啡豆"), vec!["b"]);
    assert_eq!(titles(&mut ws, "資料庫"), vec!["週會"], "改名：沿用索引裡的正文，標題換新的");
    assert_eq!(titles(&mut ws, "蘋果"), vec!["寫測試"], "資料庫改了：資料列重新整理");
    let loaded = s.loaded();
    assert!(!loaded.contains(&"a".to_string()), "只改名不用讀正文：{loaded:?}");
}

/// 開啟之後才改的（還沒搜尋過）也要算進去。
#[test]
fn changes_after_open_before_first_search() {
    let s = Shared::new(MemoryStore::with_revisions());
    let mut ws = s.open();
    fill(&mut ws);
    ids(&mut ws, "x");
    ws.save_search_index().unwrap();
    drop(ws);

    let mut ws = s.open();
    set_body(&mut ws, "a", "全新的內容");
    assert_eq!(ids(&mut ws, "全新"), vec!["a"]);
    assert!(ids(&mut ws, "資料庫").is_empty());
}

/// 存的格式壞掉或是舊版：當成沒有，全部重建。
#[test]
fn bad_saved_index_rebuilds() {
    let s = Shared::new(MemoryStore::with_revisions());
    let mut ws = s.open();
    fill(&mut ws);
    s.inner.lock().unwrap().save_search_index(b"{not json").unwrap();
    drop(ws);
    let mut ws = s.open();
    assert_eq!(ids(&mut ws, "牛奶"), vec!["b"]);
    assert!(ws.save_search_index().unwrap());
}

/// 永久刪掉的筆記：重新開啟後不能從存下來的索引裡跑出來。
#[test]
fn deleted_nodes_do_not_come_back() {
    let s = Shared::new(MemoryStore::with_revisions());
    let mut ws = s.open();
    fill(&mut ws);
    ids(&mut ws, "x");
    ws.save_search_index().unwrap();
    edit(&mut ws, WORKSPACE_DOC, |d| {
        let nodes = d.get_or_insert_map(NODES);
        let mut txn = d.transact_mut();
        nodes.remove(&mut txn, "b");
        nodes.remove(&mut txn, "db");
    });
    drop(ws);
    let mut ws = s.open();
    assert!(ids(&mut ws, "牛奶").is_empty());
    assert!(ids(&mut ws, "蘋果").is_empty());
    assert_eq!(ids(&mut ws, "資料庫"), vec!["a"]);
}

/// Web 版：沒有修改計數，文件開啟時都 hydrate 進記憶體，用內容摘要判斷哪些改過（只刪字也算改過）。
#[test]
fn web_restore_uses_content_fingerprints() {
    let s = Shared::new(MemoryStore::new());
    let mut ws = s.open();
    fill(&mut ws);
    ids(&mut ws, "x");
    let saved = ws.search_index_snapshot().unwrap().expect("有索引");
    // 只刪掉一些字（state vector 不變，delete set 變了）
    edit(&mut ws, "b", |d| {
        let t = d.get_or_insert_text(NOTE_BODY);
        let mut txn = d.transact_mut();
        t.remove_range(&mut txn, 0, 3); // 刪掉「牛奶、」
    });
    let docs = ws.list_docs().unwrap();
    let chunks: Vec<(String, Vec<Vec<u8>>)> = docs.iter().map(|id| (id.clone(), s.inner.lock().unwrap().load_doc(id).unwrap())).collect();
    drop(ws);

    let mut web = Workspace::open(Box::new(NullStore));
    // 載入順序跟上次不一樣也要算出一樣的摘要
    for (id, c) in chunks.iter().rev() {
        web.hydrate(id, c).unwrap();
    }
    web.restore_search_index(saved);
    assert!(ids(&mut web, "牛奶").is_empty(), "只刪字的修改也要重建");
    assert_eq!(ids(&mut web, "雞蛋"), vec!["b"]);
    assert_eq!(ids(&mut web, "資料庫"), vec!["a"]);
    assert_eq!(ids(&mut web, "蘋果"), vec!["r1"]);
    let again = web.search_index_snapshot().unwrap().expect("b 重建過，要再存");
    drop(web);

    // 什麼都沒改：載入後不用重建，也不用再存
    let mut web = Workspace::open(Box::new(NullStore));
    for (id, c) in &chunks {
        web.hydrate(id, c).unwrap();
    }
    web.restore_search_index(again);
    assert_eq!(ids(&mut web, "雞蛋"), vec!["b"]);
    assert!(web.search_index_snapshot().unwrap().is_none());
}

/// HTML 頁面：搜尋看得到的文字，不搜標籤和 script 的內容；改名、改內容都會更新。
#[test]
fn html_pages_index_visible_text() {
    let mut ws = Workspace::open(Box::new(MemoryStore::new()));
    let tree = new_doc();
    {
        let nodes = tree.get_or_insert_map(NODES);
        let mut txn = tree.transact_mut();
        insert_node(&mut txn, &nodes, &node("h", NodeKind::Html, "儀表板"));
    }
    ws.apply_update(WORKSPACE_DOC, &encode_state(&tree)).unwrap();
    set_body(&mut ws, "h", "<style>.營收{color:red}</style><h1 class=\"營收\">季度報告</h1><script>const 秘密 = 1</script>");
    let hits = ws.search("季度", 10).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!((hits[0].id.as_str(), hits[0].kind), ("h", sd_core::search::HitKind::Html));
    assert!(ids(&mut ws, "秘密").is_empty(), "script 的內容不算");
    assert!(ids(&mut ws, "營收").is_empty(), "class 和 style 不算");
    set_body(&mut ws, "h", "<p>改過的內容</p>");
    assert_eq!(ids(&mut ws, "改過"), vec!["h"]);
    set_title(&mut ws, "h", "新名字");
    assert_eq!(titles(&mut ws, "改過"), vec!["新名字"]);
}
