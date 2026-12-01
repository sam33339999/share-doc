use std::collections::{BTreeMap, HashMap};

use crate::history::{Version, VersionMeta};
use crate::Result;

/// 持久化介面。桌面版用 SQLite（`sd-storage`），Web 版用 [`MemoryStore`] 加上 JS 端的 IndexedDB。
pub trait Store: Send {
    /// 讀出某份文件的所有資料：第一筆是快照（如果有），後面依序是 update。
    fn load_doc(&self, doc_id: &str) -> Result<Vec<Vec<u8>>>;
    /// 追加一筆 update，回傳自上次快照以來累積的 update 數量。
    fn append_update(&mut self, doc_id: &str, update: &[u8]) -> Result<u64>;
    /// 寫入完整狀態的快照，並刪除它涵蓋的所有 update（必須是原子操作）。
    fn write_snapshot(&mut self, doc_id: &str, state: &[u8]) -> Result<()>;
    /// 列出所有存在的文件 ID。
    fn list_docs(&self) -> Result<Vec<String>>;
    fn put_blob(&mut self, id: &str, mime: &str, data: &[u8]) -> Result<()>;
    fn get_blob(&self, id: &str) -> Result<Option<(String, Vec<u8>)>>;
    fn has_blob(&self, id: &str) -> Result<bool>;
    /// 所有 blob 的 ID（排序過；同步時比對雙方缺哪些）。
    fn list_blobs(&self) -> Result<Vec<String>>;
    /// 刪掉一個 blob（連同它的「沒人用」記錄），回傳它原本的大小；本來就沒有的話回傳 0。
    fn delete_blob(&mut self, id: &str) -> Result<u64>;
    /// 沒人用的 blob 和「從什麼時候開始沒人用」（毫秒）。見 [`crate::gc`]。
    fn blob_orphans(&self) -> Result<Vec<(String, i64)>>;
    /// 記下（`Some`）或清掉（`None`）某個 blob 的「沒人用」記錄。
    fn set_blob_orphan(&mut self, id: &str, since: Option<i64>) -> Result<()>;
    /// 刪掉 blob 之後把空間還給檔案系統（做不到的話什麼都不做）。
    fn reclaim(&mut self) -> Result<()> {
        Ok(())
    }
    /// 每份文件的修改計數：內容一變（寫入 update 或快照）計數就變。沒有記錄的文件當成 0。
    /// 做不到的儲存層回傳 `None`，搜尋索引改用文件內容（state vector + delete set）判斷有沒有變。
    fn doc_revisions(&self) -> Result<Option<HashMap<String, u64>>> {
        Ok(None)
    }
    /// 上次存下來的搜尋索引（格式見 [`crate::search`]）。
    fn load_search_index(&self) -> Result<Option<Vec<u8>>> {
        Ok(None)
    }
    fn save_search_index(&mut self, _data: &[u8]) -> Result<()> {
        Ok(())
    }

    // ── 版本歷史（見 [`crate::history`]）。預設是不保存（Relay、wasm 的 NullStore；Web 版由 JS 存在 IndexedDB）。
    fn supports_versions(&self) -> bool {
        false
    }
    fn add_version(&mut self, _v: &Version) -> Result<()> {
        Err(crate::Error::Store("這個儲存層不保存版本歷史".into()))
    }
    /// 某份文件的所有版本（不含內容），新的在前。
    fn list_versions(&self, _doc_id: &str) -> Result<Vec<VersionMeta>> {
        Ok(vec![])
    }
    fn get_version(&self, _id: &str) -> Result<Option<Version>> {
        Ok(None)
    }
    /// 改名（`None` = 拿掉名字）；找不到這個版本時回傳 false。
    fn set_version_name(&mut self, _id: &str, _name: Option<&str>) -> Result<bool> {
        Ok(false)
    }
    fn delete_versions(&mut self, _ids: &[String]) -> Result<()> {
        Ok(())
    }
    /// 所有版本的正文（清 blob 時，舊版本用到的圖片也算有人用）。
    fn version_texts(&self) -> Result<Vec<String>> {
        Ok(vec![])
    }
}

#[derive(Default)]
struct MemDoc {
    snapshot: Option<Vec<u8>>,
    updates: Vec<Vec<u8>>,
}

/// 只存在記憶體裡的 Store：給測試和 wasm 使用。
#[derive(Default)]
pub struct MemoryStore {
    docs: BTreeMap<String, MemDoc>,
    blobs: BTreeMap<String, (String, Vec<u8>)>,
    orphans: BTreeMap<String, i64>,
    /// `Some` = 記錄修改計數（跟 SQLite 一樣）；`None` = 不支援（跟 Web 版一樣）。
    revs: Option<HashMap<String, u64>>,
    search_index: Option<Vec<u8>>,
    versions: BTreeMap<String, Version>,
}

impl MemoryStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// 會記錄每份文件修改計數的版本（測試桌面版的行為）。
    pub fn with_revisions() -> Self {
        Self { revs: Some(HashMap::new()), ..Self::default() }
    }

    fn bump(&mut self, doc_id: &str) {
        if let Some(r) = &mut self.revs {
            *r.entry(doc_id.to_owned()).or_default() += 1;
        }
    }
}

impl Store for MemoryStore {
    fn load_doc(&self, doc_id: &str) -> Result<Vec<Vec<u8>>> {
        Ok(match self.docs.get(doc_id) {
            None => vec![],
            Some(d) => d.snapshot.iter().cloned().chain(d.updates.iter().cloned()).collect(),
        })
    }

    fn append_update(&mut self, doc_id: &str, update: &[u8]) -> Result<u64> {
        self.bump(doc_id);
        let d = self.docs.entry(doc_id.to_owned()).or_default();
        d.updates.push(update.to_vec());
        Ok(d.updates.len() as u64)
    }

    fn write_snapshot(&mut self, doc_id: &str, state: &[u8]) -> Result<()> {
        self.bump(doc_id);
        let d = self.docs.entry(doc_id.to_owned()).or_default();
        d.snapshot = Some(state.to_vec());
        d.updates.clear();
        Ok(())
    }

    fn list_docs(&self) -> Result<Vec<String>> {
        Ok(self.docs.keys().cloned().collect())
    }

    fn put_blob(&mut self, id: &str, mime: &str, data: &[u8]) -> Result<()> {
        self.blobs.insert(id.to_owned(), (mime.to_owned(), data.to_vec()));
        Ok(())
    }

    fn get_blob(&self, id: &str) -> Result<Option<(String, Vec<u8>)>> {
        Ok(self.blobs.get(id).cloned())
    }

    fn has_blob(&self, id: &str) -> Result<bool> {
        Ok(self.blobs.contains_key(id))
    }

    fn list_blobs(&self) -> Result<Vec<String>> {
        Ok(self.blobs.keys().cloned().collect())
    }

    fn delete_blob(&mut self, id: &str) -> Result<u64> {
        self.orphans.remove(id);
        Ok(self.blobs.remove(id).map_or(0, |(_, d)| d.len() as u64))
    }

    fn blob_orphans(&self) -> Result<Vec<(String, i64)>> {
        Ok(self.orphans.iter().map(|(k, v)| (k.clone(), *v)).collect())
    }

    fn set_blob_orphan(&mut self, id: &str, since: Option<i64>) -> Result<()> {
        match since {
            Some(t) => self.orphans.insert(id.to_owned(), t),
            None => self.orphans.remove(id),
        };
        Ok(())
    }

    fn doc_revisions(&self) -> Result<Option<HashMap<String, u64>>> {
        Ok(self.revs.clone())
    }

    fn load_search_index(&self) -> Result<Option<Vec<u8>>> {
        Ok(self.search_index.clone())
    }

    fn save_search_index(&mut self, data: &[u8]) -> Result<()> {
        self.search_index = Some(data.to_vec());
        Ok(())
    }

    fn supports_versions(&self) -> bool {
        true
    }
    fn add_version(&mut self, v: &Version) -> Result<()> {
        self.versions.insert(v.meta.id.clone(), v.clone());
        Ok(())
    }
    fn list_versions(&self, doc_id: &str) -> Result<Vec<VersionMeta>> {
        let mut out: Vec<VersionMeta> = self.versions.values().filter(|v| v.meta.doc_id == doc_id).map(|v| v.meta.clone()).collect();
        out.sort_by(|a, b| b.time.cmp(&a.time).then_with(|| b.id.cmp(&a.id)));
        Ok(out)
    }
    fn get_version(&self, id: &str) -> Result<Option<Version>> {
        Ok(self.versions.get(id).cloned())
    }
    fn set_version_name(&mut self, id: &str, name: Option<&str>) -> Result<bool> {
        Ok(self.versions.get_mut(id).map(|v| v.meta.name = name.map(str::to_owned)).is_some())
    }
    fn delete_versions(&mut self, ids: &[String]) -> Result<()> {
        for id in ids {
            self.versions.remove(id);
        }
        Ok(())
    }
    fn version_texts(&self) -> Result<Vec<String>> {
        Ok(self.versions.values().map(|v| v.text.clone()).collect())
    }
}

/// 不保存任何東西的 Store：給 wasm 使用。
/// Web 版的持久化由 JS 端（IndexedDB）負責，Rust 端只保留記憶體裡的文件正本（透過 [`crate::Workspace::hydrate`] 載入）。
#[derive(Default)]
pub struct NullStore;

impl Store for NullStore {
    fn load_doc(&self, _doc_id: &str) -> Result<Vec<Vec<u8>>> {
        Ok(vec![])
    }
    fn append_update(&mut self, _doc_id: &str, _update: &[u8]) -> Result<u64> {
        Ok(0)
    }
    fn write_snapshot(&mut self, _doc_id: &str, _state: &[u8]) -> Result<()> {
        Ok(())
    }
    fn list_docs(&self) -> Result<Vec<String>> {
        Ok(vec![])
    }
    fn put_blob(&mut self, _id: &str, _mime: &str, _data: &[u8]) -> Result<()> {
        Err(crate::Error::Store("NullStore 不保存 blob".into()))
    }
    fn get_blob(&self, _id: &str) -> Result<Option<(String, Vec<u8>)>> {
        Ok(None)
    }
    fn has_blob(&self, _id: &str) -> Result<bool> {
        Ok(false)
    }
    fn list_blobs(&self) -> Result<Vec<String>> {
        Ok(vec![])
    }
    fn delete_blob(&mut self, _id: &str) -> Result<u64> {
        Ok(0)
    }
    fn blob_orphans(&self) -> Result<Vec<(String, i64)>> {
        Ok(vec![])
    }
    fn set_blob_orphan(&mut self, _id: &str, _since: Option<i64>) -> Result<()> {
        Ok(())
    }
}
