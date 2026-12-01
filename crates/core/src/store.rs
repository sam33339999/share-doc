use std::collections::BTreeMap;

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
}

impl MemoryStore {
    pub fn new() -> Self {
        Self::default()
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
        let d = self.docs.entry(doc_id.to_owned()).or_default();
        d.updates.push(update.to_vec());
        Ok(d.updates.len() as u64)
    }

    fn write_snapshot(&mut self, doc_id: &str, state: &[u8]) -> Result<()> {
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
