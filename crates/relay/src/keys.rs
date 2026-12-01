//! E2EE 的金鑰目錄（存在 accounts.sqlite；設計見 docs/architecture.md 6.1）。
//!
//! Relay 只存公鑰、包好的金鑰和用恢復碼加密的私鑰備份，自己解不開任何一把。
//!
//! - `user_keys`：每個人的公鑰。`label = 'account'` 是帳號金鑰（所有裝置共用，私鑰備份在 `backup`）；
//!   `label = 'token:<id>'` 是給某個個人存取 token（MCP 之類的工具）的金鑰，撤銷 token 時刪掉。
//!   重設帳號金鑰時舊的留著（`current = 0`），舊紀錄的簽章還要用它驗證。
//! - `room_keys`：工作區金鑰用每把公鑰各包一份（`crypto::seal`），依世代分開存。
//! - `rooms.generation`：0 = 明文；其他 = E2EE，數字是目前的世代。`rooms.rotate = 1`：有人被移除、token 被撤銷，
//!   擁有者的 App 看到後會換一代。

use base64::Engine;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::auth::{db_err, now_ms, Accounts, AuthError, Change, Role, User, R};

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS user_keys (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public BLOB NOT NULL,
  label TEXT NOT NULL,
  backup BLOB,
  current INTEGER NOT NULL DEFAULT 1,
  created INTEGER NOT NULL,
  PRIMARY KEY (user_id, public)
);
CREATE TABLE IF NOT EXISTS room_keys (
  room TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  public BLOB NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  wrapped BLOB NOT NULL,
  PRIMARY KEY (room, generation, public)
);
CREATE TABLE IF NOT EXISTS e2ee_index (
  room TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  doc TEXT NOT NULL,
  parent TEXT NOT NULL,
  kind TEXT NOT NULL,
  meta BLOB,
  PRIMARY KEY (room, doc)
);
CREATE TABLE IF NOT EXISTS device_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public BLOB NOT NULL,
  sealed BLOB,
  created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS extra_signers (
  room TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  public BLOB NOT NULL,
  PRIMARY KEY (room, user_id, public)
);
CREATE TABLE IF NOT EXISTS e2ee_links (
  room TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  doc TEXT NOT NULL,
  public BLOB NOT NULL,
  PRIMARY KEY (room, doc)
);
CREATE TABLE IF NOT EXISTS link_keys (
  room TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  doc TEXT NOT NULL,
  item TEXT NOT NULL,
  wrapped BLOB NOT NULL,
  PRIMARY KEY (room, doc, item)
);
CREATE TABLE IF NOT EXISTS blob_inbox (
  room TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  relay TEXT NOT NULL,
  generation INTEGER NOT NULL,
  record BLOB NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY (room, relay)
);
CREATE TABLE IF NOT EXISTS guest_keys (
  room TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public BLOB NOT NULL,
  item TEXT NOT NULL,
  wrapped BLOB NOT NULL,
  PRIMARY KEY (room, public, item)
);
";

pub(crate) fn migrate(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(SCHEMA).map_err(|e| e.to_string())?;
    let has = |col: &str| -> Result<bool, String> {
        conn.prepare(&format!("SELECT 1 FROM pragma_table_info('rooms') WHERE name = '{col}'")).and_then(|mut st| st.exists([])).map_err(|e| e.to_string())
    };
    // v0.13 以前的資料庫
    if !has("generation")? {
        conn.execute_batch("ALTER TABLE rooms ADD COLUMN generation INTEGER NOT NULL DEFAULT 0").map_err(|e| e.to_string())?;
    }
    if !has("rotate")? {
        conn.execute_batch("ALTER TABLE rooms ADD COLUMN rotate INTEGER NOT NULL DEFAULT 0").map_err(|e| e.to_string())?;
    }
    // v0.18：訪客上傳圖片用的收件匣公鑰
    if !has("inbox_public")? {
        conn.execute_batch("ALTER TABLE rooms ADD COLUMN inbox_public BLOB; ALTER TABLE rooms ADD COLUMN inbox_generation INTEGER NOT NULL DEFAULT 0").map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 有人失去權限：E2EE 的 room 要換一代金鑰。
pub(crate) fn mark_rotate(conn: &Connection, room: &str) -> R<()> {
    conn.execute("UPDATE rooms SET rotate = 1 WHERE id = ?1 AND generation > 0", [room]).map_err(db_err)?;
    Ok(())
}

/// 分享連結換新的或關掉：刪掉連結的公鑰和包給它的金鑰。`rotate`：拿到連結的人可能解開過，E2EE 的 room 要換一代。
pub(crate) fn drop_link(conn: &Connection, room: &str, doc: &str, rotate: bool) -> R<()> {
    let had = conn.execute("DELETE FROM e2ee_links WHERE room = ?1 AND doc = ?2", [room, doc]).map_err(db_err)? > 0;
    conn.execute("DELETE FROM link_keys WHERE room = ?1 AND doc = ?2", [room, doc]).map_err(db_err)?;
    if had && rotate {
        mark_rotate(conn, room)?;
    }
    Ok(())
}

/// 撤銷 token 時：刪掉給它的金鑰；它拿過工作區金鑰的 room 都要換一代。
pub(crate) fn drop_token_key(conn: &Connection, user_id: &str, token_id: &str) -> R<()> {
    let label = format!("token:{token_id}");
    let public: Option<Vec<u8>> = conn.query_row("SELECT public FROM user_keys WHERE user_id = ?1 AND label = ?2", [user_id, &label], |r| r.get(0)).optional().map_err(db_err)?;
    let Some(public) = public else { return Ok(()) };
    conn.execute("UPDATE rooms SET rotate = 1 WHERE generation > 0 AND id IN (SELECT room FROM room_keys WHERE public = ?1)", [&public]).map_err(db_err)?;
    conn.execute("UPDATE user_keys SET current = 0 WHERE user_id = ?1 AND public = ?2", params![user_id, public]).map_err(db_err)?;
    Ok(())
}

/// 新裝置的核准請求多久沒處理就失效。
const DEVICE_REQUEST_TTL_MS: i64 = 10 * 60 * 1000;

fn b64(b: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(b)
}

pub(crate) fn unb64(s: &str, what: &str) -> R<Vec<u8>> {
    base64::engine::general_purpose::STANDARD.decode(s.trim()).map_err(|_| AuthError::new("bad-key", format!("{what} 不是合法的 base64")))
}

fn check_public(public: &[u8]) -> R<()> {
    sd_core::crypto::PublicKeys::from_bytes(public).map(|_| ()).map_err(|_| AuthError::new("bad-key", "公鑰格式不對"))
}

#[derive(Debug, Clone, Serialize)]
pub struct KeyInfo {
    pub public: String,
    pub label: String,
    pub current: bool,
    pub created: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct MyKeys {
    pub keys: Vec<KeyInfo>,
    /// 目前帳號金鑰的私鑰備份（用恢復碼加密）；還沒設定時是 null。
    pub backup: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct WrappedKey {
    pub generation: u32,
    pub public: String,
    pub wrapped: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Holder {
    #[serde(rename = "userId")]
    pub user_id: String,
    pub name: String,
    pub email: String,
    pub role: Role,
    pub public: String,
    pub label: String,
    /// 目前這一代有沒有包給這把公鑰。
    pub wrapped: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct Signer {
    #[serde(rename = "userId")]
    pub user_id: String,
    pub public: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct RoomKeys {
    /// 0 = 明文。
    pub generation: u32,
    /// 有人失去權限，擁有者要換一代。
    pub rotate: bool,
    /// 包給自己（帳號金鑰和自己的 token 金鑰）的工作區金鑰，每一代都有。
    pub mine: Vec<WrappedKey>,
    /// 目前的成員和他們現在的公鑰（包括 token 的），App 用來補包、換金鑰。
    pub holders: Vec<Holder>,
    /// 驗證簽章用：成員、訪客，和曾經拿過這個工作區金鑰的人，所有用過的公鑰。
    pub signers: Vec<Signer>,
    /// 訪客：包給自己的文件和圖片金鑰（v0.15）。
    pub guest: Vec<GuestItem>,
    /// 收件匣的公鑰（訪客上傳圖片用；還沒有成員發布時是 null）。
    pub inbox: Option<InboxKey>,
}

#[derive(Debug, Clone, Serialize)]
pub struct InboxKey {
    pub generation: u32,
    pub public: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InboxItem {
    pub relay: String,
    pub generation: u32,
    pub record: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct GuestItem {
    pub public: String,
    pub item: String,
    pub wrapped: String,
}

/// 訪客（不是成員、只有單篇權限的人）：成員的 App 依此把金鑰包給他。
#[derive(Debug, Clone, Serialize)]
pub struct GuestInfo {
    #[serde(rename = "userId")]
    pub user_id: String,
    /// 他現在的帳號公鑰；還沒設定時是 null。
    pub public: Option<String>,
    /// 分享給他的節點。
    pub grants: Vec<String>,
    /// 已經包給他現在的公鑰的 item。
    pub has: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct IndexIn {
    pub id: String,
    pub parent: String,
    pub kind: String,
    #[serde(default)]
    pub meta: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ItemIn {
    pub item: String,
    pub wrapped: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Wrap {
    #[serde(rename = "userId")]
    pub user_id: String,
    pub public: String,
    pub wrapped: String,
}

impl Accounts {
    pub fn my_keys(&self, user: &User) -> R<MyKeys> {
        let conn = self.db();
        let mut st = conn.prepare("SELECT public, label, current, created FROM user_keys WHERE user_id = ?1 ORDER BY created").map_err(db_err)?;
        let keys = st
            .query_map([&user.id], |r| Ok(KeyInfo { public: b64(&r.get::<_, Vec<u8>>(0)?), label: r.get(1)?, current: r.get(2)?, created: r.get(3)? }))
            .map_err(db_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(db_err)?;
        let backup: Option<Vec<u8>> = conn
            .query_row("SELECT backup FROM user_keys WHERE user_id = ?1 AND label = 'account' AND current = 1", [&user.id], |r| r.get(0))
            .optional()
            .map_err(db_err)?
            .flatten();
        Ok(MyKeys { keys, backup: backup.map(|b| b64(&b)) })
    }

    /// 設定（或重設）帳號金鑰。舊的帳號金鑰留著驗證舊簽章，但不再收新包的金鑰。
    pub fn set_account_key(&self, user: &User, public: &str, backup: &str) -> R<()> {
        let public = unb64(public, "公鑰")?;
        let backup = unb64(backup, "備份")?;
        check_public(&public)?;
        if backup.len() > 1024 {
            return Err(AuthError::new("bad-key", "備份太大"));
        }
        let mut conn = self.db();
        let tx = conn.transaction().map_err(db_err)?;
        tx.execute("UPDATE user_keys SET current = 0 WHERE user_id = ?1 AND label = 'account'", [&user.id]).map_err(db_err)?;
        tx.execute(
            "INSERT INTO user_keys (user_id, public, label, backup, current, created) VALUES (?1, ?2, 'account', ?3, 1, ?4)
             ON CONFLICT (user_id, public) DO UPDATE SET current = 1, backup = excluded.backup, label = 'account'",
            params![user.id, public, backup, now_ms()],
        )
        .map_err(db_err)?;
        tx.commit().map_err(db_err)
    }

    /// 給自己的某個個人存取 token（MCP）一把金鑰。
    pub fn set_token_key(&self, user: &User, token_id: &str, public: &str) -> R<()> {
        let public = unb64(public, "公鑰")?;
        check_public(&public)?;
        let conn = self.db();
        let ok = conn.query_row("SELECT 1 FROM tokens WHERE id = ?1 AND user_id = ?2 AND kind = 'pat'", [token_id, &user.id], |_| Ok(())).optional().map_err(db_err)?.is_some();
        if !ok {
            return Err(AuthError::new("not-found", "沒有這個 token"));
        }
        let label = format!("token:{token_id}");
        conn.execute("UPDATE user_keys SET current = 0 WHERE user_id = ?1 AND label = ?2", [&user.id, &label]).map_err(db_err)?;
        conn.execute(
            "INSERT INTO user_keys (user_id, public, label, backup, current, created) VALUES (?1, ?2, ?3, NULL, 1, ?4)
             ON CONFLICT (user_id, public) DO UPDATE SET current = 1, label = excluded.label",
            params![user.id, public, label, now_ms()],
        )
        .map_err(db_err)?;
        Ok(())
    }

    /// room 目前的金鑰世代（0 = 明文）。
    pub fn generation(&self, room: &str) -> R<u32> {
        Ok(self.db().query_row("SELECT generation FROM rooms WHERE id = ?1", [room], |r| r.get(0)).optional().map_err(db_err)?.unwrap_or(0))
    }

    /// E2EE 的金鑰資訊（成員才能看）。
    pub fn room_keys(&self, room: &str, user: &User) -> R<RoomKeys> {
        let member = self.role(room, user)?.is_some();
        if !member && self.grants_for(room, &user.id)?.is_empty() {
            return Err(AuthError::new("forbidden", "你不是這個工作區的成員"));
        }
        let conn = self.db();
        let (generation, rotate): (u32, bool) = conn.query_row("SELECT generation, rotate FROM rooms WHERE id = ?1", [room], |r| Ok((r.get(0)?, r.get(1)?))).map_err(db_err)?;
        let mut st = conn
            .prepare("SELECT rk.generation, rk.public, rk.wrapped FROM room_keys rk JOIN user_keys uk ON uk.public = rk.public AND uk.user_id = rk.user_id WHERE rk.room = ?1 AND rk.user_id = ?2 AND (uk.current = 1 OR uk.label = 'account') ORDER BY rk.generation")
            .map_err(db_err)?;
        let mine = st
            .query_map([room, &user.id], |r| Ok(WrappedKey { generation: r.get(0)?, public: b64(&r.get::<_, Vec<u8>>(1)?), wrapped: b64(&r.get::<_, Vec<u8>>(2)?) }))
            .map_err(db_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(db_err)?;
        let mut st = conn.prepare("SELECT public, item, wrapped FROM guest_keys WHERE room = ?1 AND user_id = ?2 ORDER BY item").map_err(db_err)?;
        let guest = st
            .query_map([room, &user.id], |r| Ok(GuestItem { public: b64(&r.get::<_, Vec<u8>>(0)?), item: r.get(1)?, wrapped: b64(&r.get::<_, Vec<u8>>(2)?) }))
            .map_err(db_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(db_err)?;
        let mut st = conn
            .prepare(
                "SELECT u.id, u.name, u.email, m.role, uk.public, uk.label,
                        EXISTS (SELECT 1 FROM room_keys rk WHERE rk.room = m.room AND rk.generation = ?2 AND rk.public = uk.public)
                 FROM members m JOIN users u ON u.id = m.user_id JOIN user_keys uk ON uk.user_id = u.id AND uk.current = 1
                 WHERE m.room = ?1 ORDER BY u.name, uk.label",
            )
            .map_err(db_err)?;
        let holders = st
            .query_map(params![room, generation], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, Vec<u8>>(4)?, r.get::<_, String>(5)?, r.get::<_, bool>(6)?))
            })
            .map_err(db_err)?
            .filter_map(|r| r.ok())
            .filter_map(|(user_id, name, email, role, public, label, wrapped)| Role::parse(&role).map(|role| Holder { user_id, name, email, role, public: b64(&public), label, wrapped }))
            .collect();
        let mut st = conn
            .prepare(
                "SELECT DISTINCT uk.user_id, uk.public FROM user_keys uk
                 WHERE uk.user_id IN (SELECT user_id FROM members WHERE room = ?1 UNION SELECT user_id FROM room_keys WHERE room = ?1
                                      UNION SELECT user_id FROM grants WHERE room = ?1 UNION SELECT user_id FROM guest_keys WHERE room = ?1)
                 UNION SELECT user_id, public FROM extra_signers WHERE room = ?1",
            )
            .map_err(db_err)?;
        let signers = st
            .query_map([room], |r| Ok(Signer { user_id: r.get(0)?, public: b64(&r.get::<_, Vec<u8>>(1)?) }))
            .map_err(db_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(db_err)?;
        // 訪客看不到成員清單（只需要驗證簽章用的公鑰）
        let holders = if member { holders } else { vec![] };
        let inbox: Option<(u32, Vec<u8>)> = conn
            .query_row("SELECT inbox_generation, inbox_public FROM rooms WHERE id = ?1 AND inbox_public IS NOT NULL", [room], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()
            .map_err(db_err)?;
        let inbox = inbox.map(|(generation, p)| InboxKey { generation, public: b64(&p) });
        Ok(RoomKeys { generation, rotate: rotate && generation > 0 && member, mine, holders, signers, guest, inbox })
    }

    /// 檢查並寫入包好的金鑰：對象要是目前的成員、公鑰要是他現在的。
    fn put_wraps(conn: &Connection, room: &str, generation: u32, wraps: &[Wrap]) -> R<()> {
        for w in wraps {
            let public = unb64(&w.public, "公鑰")?;
            let wrapped = unb64(&w.wrapped, "金鑰")?;
            if wrapped.len() > 256 {
                return Err(AuthError::new("bad-key", "包好的金鑰太大"));
            }
            let ok = conn
                .query_row(
                    "SELECT 1 FROM user_keys uk JOIN members m ON m.user_id = uk.user_id AND m.room = ?1 WHERE uk.user_id = ?2 AND uk.public = ?3 AND uk.current = 1",
                    params![room, w.user_id, public],
                    |_| Ok(()),
                )
                .optional()
                .map_err(db_err)?
                .is_some();
            if !ok {
                return Err(AuthError::new("bad-key", "只能包給成員現在的公鑰"));
            }
            conn.execute(
                "INSERT INTO room_keys (room, generation, public, user_id, wrapped) VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT (room, generation, public) DO NOTHING",
                params![room, generation, public, w.user_id, wrapped],
            )
            .map_err(db_err)?;
        }
        Ok(())
    }

    /// 補包金鑰給還沒拿到的成員（任何拿得到金鑰的成員都能做，例如新加入的人設定好金鑰之後）。
    /// 每一代都要補（之後才加入的人也要讀得到換金鑰之前的紀錄）。
    pub fn wrap_keys(&self, room: &str, user: &User, generation: u32, wraps: &[Wrap]) -> R<()> {
        self.require(room, user, Role::Viewer)?;
        let mut conn = self.db();
        let tx = conn.transaction().map_err(db_err)?;
        let current: u32 = tx.query_row("SELECT generation FROM rooms WHERE id = ?1", [room], |r| r.get(0)).map_err(db_err)?;
        // 舊的世代也可以補：之後才加入的人要讀得到換金鑰之前的紀錄和快照
        if current == 0 || generation == 0 || generation > current {
            return Err(AuthError::new("stale-key", format!("目前是第 {current} 代金鑰")));
        }
        Self::put_wraps(&tx, room, generation, wraps)?;
        tx.commit().map_err(db_err)
    }

    /// 換一代金鑰（擁有者）：`generation` 要是目前的下一代，同時附上包給剩下的人的新金鑰。連線中的人會被要求重連。
    pub fn rotate(&self, room: &str, user: &User, generation: u32, wraps: &[Wrap]) -> R<()> {
        self.require(room, user, Role::Owner)?;
        let mut conn = self.db();
        let tx = conn.transaction().map_err(db_err)?;
        let current: u32 = tx.query_row("SELECT generation FROM rooms WHERE id = ?1", [room], |r| r.get(0)).map_err(db_err)?;
        if current == 0 {
            return Err(AuthError::new("not-e2ee", "這個工作區沒有開啟端對端加密"));
        }
        if generation != current + 1 {
            return Err(AuthError::new("stale-key", format!("目前是第 {current} 代金鑰，下一代是 {}", current + 1)));
        }
        Self::put_wraps(&tx, room, generation, wraps)?;
        if !wraps.iter().any(|w| w.user_id == user.id) {
            return Err(AuthError::new("bad-key", "新的金鑰也要包一份給自己"));
        }
        tx.execute("UPDATE rooms SET generation = ?2, rotate = 0 WHERE id = ?1", params![room, generation]).map_err(db_err)?;
        tx.commit().map_err(db_err)?;
        self.changed(Change::Rekey { room: room.into() });
        Ok(())
    }

    /// 從明文轉成 E2EE 的最後一步（擁有者；檔案由 Relay 換好之後呼叫）：設成第 1 代並存下包好的金鑰。
    pub(crate) fn enable_e2ee(&self, room: &str, user: &User, wraps: &[Wrap]) -> R<()> {
        self.require(room, user, Role::Owner)?;
        let mut conn = self.db();
        let tx = conn.transaction().map_err(db_err)?;
        let current: u32 = tx.query_row("SELECT generation FROM rooms WHERE id = ?1", [room], |r| r.get(0)).map_err(db_err)?;
        if current != 0 {
            return Err(AuthError::new("already-e2ee", "這個工作區已經開啟端對端加密"));
        }
        Self::put_wraps(&tx, room, 1, wraps)?;
        if !wraps.iter().any(|w| w.user_id == user.id) {
            return Err(AuthError::new("bad-key", "金鑰也要包一份給自己"));
        }
        tx.execute("UPDATE rooms SET generation = 1, rotate = 0 WHERE id = ?1", [room]).map_err(db_err)?;
        tx.commit().map_err(db_err)?;
        self.changed(Change::Rekey { room: room.into() });
        Ok(())
    }

    /// 發布收件匣的公鑰（可以編輯以上的成員；要是目前這一代）。
    pub fn set_inbox_key(&self, room: &str, user: &User, generation: u32, public: &str) -> R<()> {
        self.require(room, user, Role::Editor)?;
        let public = unb64(public, "公鑰")?;
        check_public(&public)?;
        let conn = self.db();
        let current: u32 = conn.query_row("SELECT generation FROM rooms WHERE id = ?1", [room], |r| r.get(0)).map_err(db_err)?;
        if current == 0 || generation != current {
            return Err(AuthError::new("stale-key", format!("目前是第 {current} 代金鑰")));
        }
        conn.execute("UPDATE rooms SET inbox_public = ?2, inbox_generation = ?3 WHERE id = ?1", params![room, public, generation]).map_err(db_err)?;
        Ok(())
    }

    /// 訪客上傳了一張圖：可以編輯的人（成員或有「可以編輯」單篇權限的訪客）才能放。
    pub fn put_inbox(&self, room: &str, user: &User, item: &InboxItem) -> R<()> {
        let can = self.role(room, user)?.is_some_and(Role::can_write) || self.grants_for(room, &user.id)?.iter().any(|(_, r)| r.can_write());
        if !can {
            return Err(AuthError::new("forbidden", "需要可以編輯的權限"));
        }
        if !sd_core::blob::is_valid_blob_id(&item.relay) {
            return Err(AuthError::new("bad-id", "blob ID 是 64 個十六進位字元"));
        }
        let record = unb64(&item.record, "紀錄")?;
        if record.len() > 4096 {
            return Err(AuthError::new("bad-key", "紀錄太大"));
        }
        self.db()
            .execute(
                "INSERT OR REPLACE INTO blob_inbox (room, relay, generation, record, created) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![room, item.relay, item.generation, record, now_ms()],
            )
            .map_err(db_err)?;
        Ok(())
    }

    /// 收件匣（可以編輯以上的成員：他們的 App 把圖片改用工作區金鑰重新存）。
    pub fn inbox(&self, room: &str, user: &User) -> R<Vec<InboxItem>> {
        self.require(room, user, Role::Editor)?;
        let conn = self.db();
        let mut st = conn.prepare("SELECT relay, generation, record FROM blob_inbox WHERE room = ?1 ORDER BY created").map_err(db_err)?;
        let rows = st
            .query_map([room], |r| Ok(InboxItem { relay: r.get(0)?, generation: r.get(1)?, record: b64(&r.get::<_, Vec<u8>>(2)?) }))
            .map_err(db_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(db_err)?;
        Ok(rows)
    }

    pub fn delete_inbox(&self, room: &str, user: &User, relay: &str) -> R<()> {
        self.require(room, user, Role::Editor)?;
        self.db().execute("DELETE FROM blob_inbox WHERE room = ?1 AND relay = ?2", [room, relay]).map_err(db_err)?;
        Ok(())
    }

    /// 上傳權限索引（可以編輯以上的成員；整份換掉）。連線中的人重新計算能存取的文件。
    pub fn put_index(&self, room: &str, user: &User, entries: &[IndexIn]) -> R<()> {
        self.require(room, user, Role::Editor)?;
        if entries.len() > 1_000_000 {
            return Err(AuthError::new("bad-index", "索引太大"));
        }
        let mut conn = self.db();
        let tx = conn.transaction().map_err(db_err)?;
        let generation: u32 = tx.query_row("SELECT generation FROM rooms WHERE id = ?1", [room], |r| r.get(0)).map_err(db_err)?;
        if generation == 0 {
            return Err(AuthError::new("not-e2ee", "這個工作區沒有開啟端對端加密"));
        }
        tx.execute("DELETE FROM e2ee_index WHERE room = ?1", [room]).map_err(db_err)?;
        {
            let mut st = tx.prepare("INSERT OR REPLACE INTO e2ee_index (room, doc, parent, kind, meta) VALUES (?1, ?2, ?3, ?4, ?5)").map_err(db_err)?;
            for e in entries {
                if !sd_core::workspace::is_valid_doc_id(&e.id) || !matches!(e.kind.as_str(), "folder" | "note" | "database" | "row") || e.parent.len() > 100 {
                    return Err(AuthError::new("bad-index", format!("索引的節點格式不對：{}", e.id)));
                }
                let meta = e.meta.as_deref().map(|m| unb64(m, "標題")).transpose()?;
                if meta.as_ref().is_some_and(|m| m.len() > 4096) {
                    return Err(AuthError::new("bad-index", "標題太長"));
                }
                st.execute(params![room, e.id, e.parent, e.kind, meta]).map_err(db_err)?;
            }
        }
        tx.commit().map_err(db_err)?;
        self.changed(Change::Grants { room: room.into() });
        Ok(())
    }

    /// 權限索引：(ID, 上層, 種類, 加密的標題)。
    pub fn index(&self, room: &str) -> R<Vec<(String, String, String, Option<String>)>> {
        let conn = self.db();
        let mut st = conn.prepare("SELECT doc, parent, kind, meta FROM e2ee_index WHERE room = ?1").map_err(db_err)?;
        let rows = st
            .query_map([room], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get::<_, Option<Vec<u8>>>(3)?.map(|m| b64(&m)))))
            .map_err(db_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(db_err)?;
        Ok(rows)
    }

    /// 訪客清單（可以編輯以上的成員看得到，他們的 App 負責把金鑰包給訪客）。
    pub fn guests(&self, room: &str, user: &User) -> R<Vec<GuestInfo>> {
        self.require(room, user, Role::Editor)?;
        let conn = self.db();
        let mut st = conn
            .prepare("SELECT DISTINCT g.user_id FROM grants g WHERE g.room = ?1 AND NOT EXISTS (SELECT 1 FROM members m WHERE m.room = g.room AND m.user_id = g.user_id)")
            .map_err(db_err)?;
        let ids: Vec<String> = st.query_map([room], |r| r.get(0)).map_err(db_err)?.collect::<Result<_, _>>().map_err(db_err)?;
        let mut out = vec![];
        // 分享連結也當成一位訪客（成員的 App 把那一頁、底下新增的頁面的金鑰包給連結的公鑰）
        let mut st = conn.prepare("SELECT doc, public FROM e2ee_links WHERE room = ?1 ORDER BY doc").map_err(db_err)?;
        let links: Vec<(String, Vec<u8>)> = st.query_map([room], |r| Ok((r.get(0)?, r.get(1)?))).map_err(db_err)?.collect::<Result<_, _>>().map_err(db_err)?;
        for (doc, public) in links {
            let mut st = conn.prepare("SELECT item FROM link_keys WHERE room = ?1 AND doc = ?2").map_err(db_err)?;
            let has: Vec<String> = st.query_map([room, &doc], |r| r.get(0)).map_err(db_err)?.collect::<Result<_, _>>().map_err(db_err)?;
            out.push(GuestInfo { user_id: format!("link:{doc}"), public: Some(b64(&public)), grants: vec![doc], has });
        }
        for id in ids {
            let public: Option<Vec<u8>> = conn
                .query_row("SELECT public FROM user_keys WHERE user_id = ?1 AND label = 'account' AND current = 1", [&id], |r| r.get(0))
                .optional()
                .map_err(db_err)?;
            let mut st = conn.prepare("SELECT doc FROM grants WHERE room = ?1 AND user_id = ?2 ORDER BY doc").map_err(db_err)?;
            let grants: Vec<String> = st.query_map([room, &id], |r| r.get(0)).map_err(db_err)?.collect::<Result<_, _>>().map_err(db_err)?;
            let has: Vec<String> = match &public {
                Some(p) => {
                    let mut st = conn.prepare("SELECT item FROM guest_keys WHERE room = ?1 AND public = ?2").map_err(db_err)?;
                    st.query_map(params![room, p], |r| r.get(0)).map_err(db_err)?.collect::<Result<_, _>>().map_err(db_err)?
                }
                None => vec![],
            };
            out.push(GuestInfo { user_id: id, public: public.map(|p| b64(&p)), grants, has });
        }
        Ok(out)
    }

    /// 新裝置要求核准（沒有恢復碼時）：登記一把臨時公鑰。同一個帳號最多 5 個還沒處理的請求，10 分鐘後失效。
    pub fn request_device(&self, user: &User, public: &str) -> R<String> {
        let public = unb64(public, "公鑰")?;
        check_public(&public)?;
        let conn = self.db();
        conn.execute("DELETE FROM device_requests WHERE created < ?1", [now_ms() - DEVICE_REQUEST_TTL_MS]).map_err(db_err)?;
        let n: i64 = conn.query_row("SELECT count(*) FROM device_requests WHERE user_id = ?1 AND sealed IS NULL", [&user.id], |r| r.get(0)).map_err(db_err)?;
        if n >= 5 {
            return Err(AuthError::new("rate-limited", "還沒處理的裝置請求太多了，請稍後再試"));
        }
        let id = hex::encode(crate::auth::random_id_bytes());
        conn.execute("INSERT INTO device_requests (id, user_id, public, sealed, created) VALUES (?1, ?2, ?3, NULL, ?4)", params![id, user.id, public, now_ms()]).map_err(db_err)?;
        Ok(id)
    }

    /// 等著核准的裝置（已經解鎖的裝置看）。
    pub fn device_requests(&self, user: &User) -> R<Vec<serde_json::Value>> {
        let conn = self.db();
        let mut st = conn
            .prepare("SELECT id, public, created FROM device_requests WHERE user_id = ?1 AND sealed IS NULL AND created >= ?2 ORDER BY created")
            .map_err(db_err)?;
        let rows = st
            .query_map(params![user.id, now_ms() - DEVICE_REQUEST_TTL_MS], |r| {
                Ok(serde_json::json!({ "id": r.get::<_, String>(0)?, "public": b64(&r.get::<_, Vec<u8>>(1)?), "created": r.get::<_, i64>(2)? }))
            })
            .map_err(db_err)?
            .collect::<Result<_, _>>()
            .map_err(db_err)?;
        Ok(rows)
    }

    /// 核准：已經解鎖的裝置把帳號私鑰包給新裝置的臨時公鑰。
    pub fn approve_device(&self, user: &User, id: &str, sealed: &str) -> R<()> {
        let sealed = unb64(sealed, "金鑰")?;
        if sealed.len() > 1024 {
            return Err(AuthError::new("bad-key", "金鑰包太大"));
        }
        let n = self
            .db()
            .execute("UPDATE device_requests SET sealed = ?3 WHERE id = ?1 AND user_id = ?2 AND sealed IS NULL", params![id, user.id, sealed])
            .map_err(db_err)?;
        if n == 0 {
            return Err(AuthError::new("not-found", "這個請求不在了（可能已經過期）"));
        }
        Ok(())
    }

    /// 新裝置查詢：核准了就回傳包好的私鑰（拿過一次就刪掉）。
    pub fn device_result(&self, user: &User, id: &str) -> R<Option<String>> {
        let conn = self.db();
        let row: Option<Option<Vec<u8>>> = conn
            .query_row("SELECT sealed FROM device_requests WHERE id = ?1 AND user_id = ?2 AND created >= ?3", params![id, user.id, now_ms() - DEVICE_REQUEST_TTL_MS], |r| r.get(0))
            .optional()
            .map_err(db_err)?;
        match row {
            None => Err(AuthError::new("not-found", "這個請求不在了（可能被拒絕或已經過期）")),
            Some(None) => Ok(None),
            Some(Some(s)) => {
                conn.execute("DELETE FROM device_requests WHERE id = ?1", [id]).map_err(db_err)?;
                Ok(Some(b64(&s)))
            }
        }
    }

    /// 拒絕（舊裝置）或取消（新裝置）。
    pub fn cancel_device(&self, user: &User, id: &str) -> R<()> {
        self.db().execute("DELETE FROM device_requests WHERE id = ?1 AND user_id = ?2", [id, &user.id]).map_err(db_err)?;
        Ok(())
    }

    /// 登記分享連結的公鑰（E2EE；擁有者，要先開好連結）。公鑰從網址 `#k=` 後面的連結金鑰算出來，伺服器拿不到連結金鑰。
    pub fn set_link_key(&self, room: &str, user: &User, doc: &str, public: &str) -> R<()> {
        self.require(room, user, Role::Owner)?;
        let public = unb64(public, "公鑰")?;
        check_public(&public)?;
        let conn = self.db();
        let active = conn
            .query_row("SELECT 1 FROM invites WHERE kind = 'doc' AND room = ?1 AND doc = ?2 AND expires >= ?3", params![room, doc, now_ms()], |_| Ok(()))
            .optional()
            .map_err(db_err)?
            .is_some();
        if !active {
            return Err(AuthError::new("not-found", "這一頁沒有開分享連結"));
        }
        drop_link(&conn, room, doc, false)?;
        conn.execute("INSERT INTO e2ee_links (room, doc, public) VALUES (?1, ?2, ?3)", params![room, doc, public]).map_err(db_err)?;
        Ok(())
    }

    /// 拿到分享連結的人：連結的金鑰包（還要用網址裡的連結金鑰才打得開）。
    pub fn link_items(&self, code: &str, user: &User) -> R<serde_json::Value> {
        let conn = self.db();
        let (_, room, _, doc) = Self::valid_invite(&conn, code)?;
        let (Some(room), Some(doc)) = (room, doc) else { return Err(AuthError::new("invite-invalid", "這不是分享連結")) };
        let _ = user;
        let mut st = conn.prepare("SELECT item, wrapped FROM link_keys WHERE room = ?1 AND doc = ?2 ORDER BY item").map_err(db_err)?;
        let items: Vec<serde_json::Value> = st
            .query_map([&room, &doc], |r| Ok(serde_json::json!({ "item": r.get::<_, String>(0)?, "wrapped": b64(&r.get::<_, Vec<u8>>(1)?) })))
            .map_err(db_err)?
            .collect::<Result<_, _>>()
            .map_err(db_err)?;
        Ok(serde_json::json!({ "room": room, "doc": doc, "items": items }))
    }

    /// 把金鑰包給訪客（可以編輯以上的成員）。對象要是有單篇權限的訪客、公鑰要是他現在的帳號金鑰；
    /// `link:<文件 ID>` 是分享連結（公鑰要是登記的那把）。訪客也可以包給自己（從分享連結的金鑰包改包過來）。
    pub fn put_guest_keys(&self, room: &str, user: &User, target: &str, public: &str, items: &[ItemIn]) -> R<()> {
        let public = unb64(public, "公鑰")?;
        if let Some(doc) = target.strip_prefix("link:") {
            self.require(room, user, Role::Editor)?;
            let mut conn = self.db();
            let tx = conn.transaction().map_err(db_err)?;
            let registered: Option<Vec<u8>> = tx.query_row("SELECT public FROM e2ee_links WHERE room = ?1 AND doc = ?2", [room, doc], |r| r.get(0)).optional().map_err(db_err)?;
            if registered.as_deref() != Some(public.as_slice()) {
                return Err(AuthError::new("bad-key", "這個分享連結的公鑰不對"));
            }
            for it in items {
                let wrapped = unb64(&it.wrapped, "金鑰")?;
                if it.item.len() > 200 || wrapped.len() > 64 * 1024 {
                    return Err(AuthError::new("bad-key", "金鑰包太大"));
                }
                tx.execute("INSERT INTO link_keys (room, doc, item, wrapped) VALUES (?1, ?2, ?3, ?4) ON CONFLICT DO NOTHING", params![room, doc, it.item, wrapped])
                    .map_err(db_err)?;
            }
            return tx.commit().map_err(db_err);
        }
        if target != user.id {
            self.require(room, user, Role::Editor)?;
        }
        let mut conn = self.db();
        let tx = conn.transaction().map_err(db_err)?;
        let ok = tx
            .query_row(
                "SELECT 1 FROM user_keys uk WHERE uk.user_id = ?2 AND uk.public = ?3 AND uk.label = 'account' AND uk.current = 1
                 AND EXISTS (SELECT 1 FROM grants g WHERE g.room = ?1 AND g.user_id = ?2)",
                params![room, target, public],
                |_| Ok(()),
            )
            .optional()
            .map_err(db_err)?
            .is_some();
        if !ok {
            return Err(AuthError::new("bad-key", "只能包給有分享頁面的訪客現在的公鑰"));
        }
        for it in items {
            let wrapped = unb64(&it.wrapped, "金鑰")?;
            if it.item.len() > 200 || wrapped.len() > 64 * 1024 {
                return Err(AuthError::new("bad-key", "金鑰包太大"));
            }
            tx.execute(
                "INSERT INTO guest_keys (room, user_id, public, item, wrapped) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT (room, public, item) DO NOTHING",
                params![room, target, public, it.item, wrapped],
            )
            .map_err(db_err)?;
        }
        tx.commit().map_err(db_err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::Registration;
    use sd_core::crypto::{seal, AccountKeys};

    fn setup() -> (tempfile::TempDir, Accounts, User, User) {
        let dir = tempfile::tempdir().unwrap();
        let a = Accounts::open(&dir.path().join("accounts.sqlite"), Registration::Open).unwrap();
        let (owner, _) = a.register("o@x.com", "password1", "Owner", None).unwrap();
        let (bob, _) = a.register("b@x.com", "password1", "Bob", None).unwrap();
        a.access("r1", &owner).unwrap();
        let code = a.create_room_invite("r1", &owner, Role::Editor, 5).unwrap();
        a.accept_invite(&code, &bob).unwrap();
        (dir, a, owner, bob)
    }

    fn wrap_for(user: &User, k: &AccountKeys, wk: &[u8]) -> Wrap {
        Wrap { user_id: user.id.clone(), public: b64(&k.public().to_bytes()), wrapped: b64(&seal(&k.public(), wk)) }
    }

    #[test]
    fn keys_enable_rotate() {
        let (_d, a, owner, bob) = setup();
        let ko = AccountKeys::generate();
        let kb = AccountKeys::generate();
        assert!(a.my_keys(&owner).unwrap().backup.is_none());
        a.set_account_key(&owner, &b64(&ko.public().to_bytes()), &b64(b"backup")).unwrap();
        assert_eq!(a.my_keys(&owner).unwrap().backup.as_deref(), Some(b64(b"backup").as_str()));
        assert!(a.set_account_key(&owner, &b64(&[1u8; 10]), &b64(b"x")).is_err(), "公鑰格式");

        // 還沒設定金鑰的人不能包
        assert!(a.enable_e2ee("r1", &owner, &[wrap_for(&bob, &kb, &[1; 32])]).is_err());
        assert!(a.enable_e2ee("r1", &bob, &[]).is_err(), "只有擁有者");
        a.enable_e2ee("r1", &owner, &[wrap_for(&owner, &ko, &[1; 32])]).unwrap();
        assert_eq!(a.generation("r1").unwrap(), 1);
        assert!(a.take_changes().contains(&Change::Rekey { room: "r1".into() }));

        // bob 之後才設定金鑰：holders 裡看得到他還沒拿到，任何成員都能補包
        a.set_account_key(&bob, &b64(&kb.public().to_bytes()), &b64(b"b")).unwrap();
        let info = a.room_keys("r1", &owner).unwrap();
        assert!(info.holders.iter().any(|h| h.user_id == bob.id && !h.wrapped));
        assert!(a.wrap_keys("r1", &owner, 2, &[wrap_for(&bob, &kb, &[1; 32])]).is_err(), "世代不對");
        a.wrap_keys("r1", &owner, 1, &[wrap_for(&bob, &kb, &[1; 32])]).unwrap();
        let mine = a.room_keys("r1", &bob).unwrap().mine;
        assert_eq!(mine.len(), 1);
        assert_eq!(&kb.open(&unb64(&mine[0].wrapped, "").unwrap()).unwrap()[..], &[1u8; 32]);

        // 移除 bob：要換金鑰；換了之後 bob 拿不到新的
        a.remove_member("r1", &owner, &bob.id).unwrap();
        assert!(a.room_keys("r1", &owner).unwrap().rotate);
        assert!(a.rotate("r1", &owner, 3, &[wrap_for(&owner, &ko, &[2; 32])]).is_err(), "要剛好下一代");
        assert!(a.rotate("r1", &owner, 2, &[wrap_for(&bob, &kb, &[2; 32])]).is_err(), "不能包給已經不是成員的人");
        a.rotate("r1", &owner, 2, &[wrap_for(&owner, &ko, &[2; 32])]).unwrap();
        let info = a.room_keys("r1", &owner).unwrap();
        assert_eq!(info.generation, 2);
        assert!(!info.rotate);
        assert_eq!(info.mine.iter().map(|w| w.generation).collect::<Vec<_>>(), vec![1, 2]);
        // bob 的公鑰還在 signers 裡（他之前寫的紀錄要能驗證）
        assert!(info.signers.iter().any(|s| s.user_id == bob.id));
    }

    #[test]
    fn token_keys_and_revocation() {
        let (_d, a, owner, _) = setup();
        let ko = AccountKeys::generate();
        a.set_account_key(&owner, &b64(&ko.public().to_bytes()), &b64(b"b")).unwrap();
        a.enable_e2ee("r1", &owner, &[wrap_for(&owner, &ko, &[1; 32])]).unwrap();
        let (tok, _) = a.create_pat(&owner, "MCP").unwrap();
        let kt = AccountKeys::generate();
        assert!(a.set_token_key(&owner, "nope", &b64(&kt.public().to_bytes())).is_err());
        a.set_token_key(&owner, &tok.id, &b64(&kt.public().to_bytes())).unwrap();
        a.wrap_keys("r1", &owner, 1, &[wrap_for(&owner, &kt, &[1; 32])]).unwrap();
        assert_eq!(a.room_keys("r1", &owner).unwrap().mine.len(), 2);
        a.revoke_token(&owner, &tok.id).unwrap();
        let info = a.room_keys("r1", &owner).unwrap();
        assert!(info.rotate, "token 拿過金鑰，要換一代");
        assert_eq!(info.mine.len(), 1, "作廢的 token 金鑰不再列出");
        assert!(!info.holders.iter().any(|h| h.label.starts_with("token:")));
    }
}
