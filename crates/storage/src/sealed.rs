//! SQLite 實作的 [`SealedStore`]：Relay 上 E2EE room 的密文紀錄、快照和加密過的 blob（`<room>.e2ee.db`）。

use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};
use sd_core::e2ee::{Sealed, SealedStore};
use sd_core::{Error, Result};

fn err(e: rusqlite::Error) -> Error {
    Error::Store(e.to_string())
}

const SCHEMA: &str = r#"
PRAGMA auto_vacuum = INCREMENTAL;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- 每份文件最後一筆的編號（快照取代掉的也算，編號不會重複使用）
CREATE TABLE IF NOT EXISTS docs (doc TEXT PRIMARY KEY, last_seq INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS entries (
  doc TEXT NOT NULL,
  seq INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  author TEXT NOT NULL,
  data BLOB NOT NULL,
  sig BLOB NOT NULL,
  PRIMARY KEY (doc, seq)
);
CREATE TABLE IF NOT EXISTS snapshots (
  doc TEXT PRIMARY KEY,
  upto INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  author TEXT NOT NULL,
  data BLOB NOT NULL,
  sig BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, data BLOB NOT NULL);
"#;

pub const SEALED_FORMAT_VERSION: &str = "1";

pub struct SqliteSealedStore {
    conn: Connection,
}

impl SqliteSealedStore {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        Self::init(Connection::open(path).map_err(err)?)
    }

    pub fn open_in_memory() -> Result<Self> {
        Self::init(Connection::open_in_memory().map_err(err)?)
    }

    fn init(conn: Connection) -> Result<Self> {
        conn.execute_batch(SCHEMA).map_err(err)?;
        let version: Option<String> = conn.query_row("SELECT value FROM meta WHERE key = 'format'", [], |r| r.get(0)).optional().map_err(err)?;
        match version.as_deref() {
            None => {
                conn.execute("INSERT INTO meta (key, value) VALUES ('format', ?1)", [SEALED_FORMAT_VERSION]).map_err(err)?;
            }
            Some(SEALED_FORMAT_VERSION) => {}
            Some(v) => return Err(Error::Store(format!("不支援的加密資料格式版本：{v}"))),
        }
        Ok(Self { conn })
    }
}

fn row_sealed(r: &rusqlite::Row, at: usize) -> rusqlite::Result<Sealed> {
    Ok(Sealed { generation: r.get(at)?, author: r.get(at + 1)?, data: r.get(at + 2)?, sig: r.get(at + 3)? })
}

impl SealedStore for SqliteSealedStore {
    fn append(&mut self, doc: &str, s: &Sealed) -> Result<u64> {
        let tx = self.conn.transaction().map_err(err)?;
        let last: u64 = tx.query_row("SELECT last_seq FROM docs WHERE doc = ?1", [doc], |r| r.get(0)).optional().map_err(err)?.unwrap_or(0);
        let seq = last + 1;
        tx.execute("INSERT INTO docs (doc, last_seq) VALUES (?1, ?2) ON CONFLICT (doc) DO UPDATE SET last_seq = excluded.last_seq", params![doc, seq]).map_err(err)?;
        tx.execute(
            "INSERT INTO entries (doc, seq, generation, author, data, sig) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![doc, seq, s.generation, s.author, s.data, s.sig],
        )
        .map_err(err)?;
        tx.commit().map_err(err)?;
        Ok(seq)
    }

    fn snapshot(&self, doc: &str) -> Result<Option<(u64, Sealed)>> {
        self.conn
            .query_row("SELECT upto, generation, author, data, sig FROM snapshots WHERE doc = ?1", [doc], |r| Ok((r.get(0)?, row_sealed(r, 1)?)))
            .optional()
            .map_err(err)
    }

    fn entries_after(&self, doc: &str, after: u64) -> Result<Vec<(u64, Sealed)>> {
        let mut st = self.conn.prepare_cached("SELECT seq, generation, author, data, sig FROM entries WHERE doc = ?1 AND seq > ?2 ORDER BY seq").map_err(err)?;
        let rows = st.query_map(params![doc, after], |r| Ok((r.get(0)?, row_sealed(r, 1)?))).map_err(err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(err)
    }

    fn put_snapshot(&mut self, doc: &str, upto: u64, s: &Sealed) -> Result<()> {
        let tx = self.conn.transaction().map_err(err)?;
        tx.execute(
            "INSERT INTO snapshots (doc, upto, generation, author, data, sig) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT (doc) DO UPDATE SET upto = excluded.upto, generation = excluded.generation, author = excluded.author, data = excluded.data, sig = excluded.sig",
            params![doc, upto, s.generation, s.author, s.data, s.sig],
        )
        .map_err(err)?;
        tx.execute("DELETE FROM entries WHERE doc = ?1 AND seq <= ?2", params![doc, upto]).map_err(err)?;
        tx.execute("INSERT INTO docs (doc, last_seq) VALUES (?1, ?2) ON CONFLICT (doc) DO UPDATE SET last_seq = max(last_seq, excluded.last_seq)", params![doc, upto]).map_err(err)?;
        tx.commit().map_err(err)
    }

    fn docs(&self) -> Result<Vec<String>> {
        let mut st = self.conn.prepare("SELECT doc FROM docs ORDER BY doc").map_err(err)?;
        let rows = st.query_map([], |r| r.get(0)).map_err(err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(err)
    }

    fn last_seq(&self, doc: &str) -> Result<u64> {
        Ok(self.conn.query_row("SELECT last_seq FROM docs WHERE doc = ?1", [doc], |r| r.get(0)).optional().map_err(err)?.unwrap_or(0))
    }

    fn pending(&self, doc: &str) -> Result<u32> {
        self.conn.query_row("SELECT count(*) FROM entries WHERE doc = ?1", [doc], |r| r.get(0)).map_err(err)
    }

    fn put_blob(&mut self, id: &str, data: &[u8]) -> Result<()> {
        self.conn.execute("INSERT OR IGNORE INTO blobs (id, data) VALUES (?1, ?2)", params![id, data]).map_err(err)?;
        Ok(())
    }

    fn get_blob(&self, id: &str) -> Result<Option<Vec<u8>>> {
        self.conn.query_row("SELECT data FROM blobs WHERE id = ?1", [id], |r| r.get(0)).optional().map_err(err)
    }

    fn has_blob(&self, id: &str) -> Result<bool> {
        Ok(self.conn.query_row("SELECT 1 FROM blobs WHERE id = ?1", [id], |_| Ok(())).optional().map_err(err)?.is_some())
    }

    fn list_blobs(&self) -> Result<Vec<String>> {
        let mut st = self.conn.prepare("SELECT id FROM blobs ORDER BY id").map_err(err)?;
        let rows = st.query_map([], |r| r.get(0)).map_err(err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(err)
    }

    fn delete_blob(&mut self, id: &str) -> Result<bool> {
        let n = self.conn.execute("DELETE FROM blobs WHERE id = ?1", [id]).map_err(err)?;
        if n > 0 {
            let _ = self.conn.execute_batch("PRAGMA incremental_vacuum");
        }
        Ok(n > 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(n: u8) -> Sealed {
        Sealed { generation: 1, author: format!("u{n}"), data: vec![n; 10], sig: vec![n; 64] }
    }

    #[test]
    fn entries_snapshots_blobs() {
        let mut st = SqliteSealedStore::open_in_memory().unwrap();
        assert_eq!(st.append("a", &s(1)).unwrap(), 1);
        assert_eq!(st.append("a", &s(2)).unwrap(), 2);
        assert_eq!(st.append("b", &s(3)).unwrap(), 1);
        assert_eq!(st.entries_after("a", 1).unwrap(), vec![(2, s(2))]);
        assert_eq!(st.pending("a").unwrap(), 2);
        st.put_snapshot("a", 2, &s(9)).unwrap();
        assert_eq!(st.snapshot("a").unwrap(), Some((2, s(9))));
        assert!(st.entries_after("a", 0).unwrap().is_empty());
        assert_eq!(st.pending("a").unwrap(), 0);
        // 合併後編號接著往下，不會重複
        assert_eq!(st.append("a", &s(4)).unwrap(), 3);
        assert_eq!(st.last_seq("a").unwrap(), 3);
        assert_eq!(st.docs().unwrap(), vec!["a", "b"]);
        // 從明文轉換時直接放快照（當成第 1 筆）
        st.put_snapshot("c", 1, &s(5)).unwrap();
        assert_eq!(st.last_seq("c").unwrap(), 1);
        assert_eq!(st.append("c", &s(6)).unwrap(), 2);
        assert_eq!(st.docs().unwrap(), vec!["a", "b", "c"]);

        st.put_blob("x", b"ct").unwrap();
        assert!(st.has_blob("x").unwrap());
        assert_eq!(st.get_blob("x").unwrap().unwrap(), b"ct");
        assert_eq!(st.list_blobs().unwrap(), vec!["x"]);
        assert!(st.delete_blob("x").unwrap());
        assert!(!st.delete_blob("x").unwrap());
    }
}
