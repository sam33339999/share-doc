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
}
