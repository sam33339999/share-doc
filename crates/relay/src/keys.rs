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
    Ok(())
}

/// 有人失去權限：E2EE 的 room 要換一代金鑰。
pub(crate) fn mark_rotate(conn: &Connection, room: &str) -> R<()> {
    conn.execute("UPDATE rooms SET rotate = 1 WHERE id = ?1 AND generation > 0", [room]).map_err(db_err)?;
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
    /// 驗證簽章用：成員和曾經拿過這個工作區金鑰的人，所有用過的公鑰。
    pub signers: Vec<Signer>,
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
        self.require(room, user, Role::Viewer)?;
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
                 WHERE uk.user_id IN (SELECT user_id FROM members WHERE room = ?1 UNION SELECT user_id FROM room_keys WHERE room = ?1)
                 ORDER BY uk.user_id, uk.created",
            )
            .map_err(db_err)?;
        let signers = st
            .query_map([room], |r| Ok(Signer { user_id: r.get(0)?, public: b64(&r.get::<_, Vec<u8>>(1)?) }))
            .map_err(db_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(db_err)?;
        Ok(RoomKeys { generation, rotate: rotate && generation > 0, mine, holders, signers })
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

    /// E2EE 的 room 不能分享單頁給訪客（v0.15 才做）。
    pub(crate) fn forbid_guests(&self, room: &str) -> R<()> {
        if self.generation(room)? > 0 {
            return Err(AuthError::new("e2ee-no-share", "端對端加密的工作區還不能分享單頁，請改用邀請成員"));
        }
        Ok(())
    }

    /// E2EE 的 room 不能有訪客：已經有單篇分享的 room 不能轉換。
    pub(crate) fn has_grants(&self, room: &str) -> R<bool> {
        Ok(self.db().query_row("SELECT 1 FROM grants WHERE room = ?1 LIMIT 1", [room], |_| Ok(())).optional().map_err(db_err)?.is_some())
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
        assert!(a.forbid_guests("r1").is_err());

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
