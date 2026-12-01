//! 帳號、登入 token、工作區（room）的成員和角色、邀請。存在 `<data>/accounts.db`（跟 room 的 `.db` 分開）。
//!
//! - 密碼用 Argon2id；token 是 32 bytes 隨機值，資料庫只存 SHA-256
//! - session token 90 天沒用就失效（每次使用都會延長）；個人存取 token（PAT，給 MCP 之類的工具）不會自動失效，可以撤銷
//! - 第一個註冊的人是管理員。註冊模式預設只限邀請：管理員的註冊邀請、工作區邀請都能用來註冊
//! - room 還沒有主人時，第一個連進來（或用 HTTP 存取）的登入使用者成為 owner
//! - 單篇權限（grants）：對檔案樹的某個節點（資料夾、資料庫、筆記）給某人 editor / viewer。只會「加」權限：
//!   成員的實際權限是工作區角色和 grant 取高的；不是成員、只有 grant 的人是訪客，只看得到分享給他的頁面。
//!   分享連結是 kind = 'doc' 的邀請（接受後變成 grant，也能用來註冊）

use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use argon2::password_hash::phc::PasswordHash;
use argon2::password_hash::{PasswordHasher, PasswordVerifier};
use argon2::Argon2;
use base64::Engine;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use sha2::{Digest, Sha256};

/// session token 多久沒用就失效。
pub const SESSION_TTL_MS: i64 = 90 * 24 * 60 * 60 * 1000;
/// 邀請預設的有效期限。
pub const INVITE_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;
/// 每個 email + IP 一分鐘內最多登入失敗幾次。
const LOGIN_FAILS_PER_MINUTE: u32 = 10;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Viewer,
    Editor,
    Owner,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Role::Viewer => "viewer",
            Role::Editor => "editor",
            Role::Owner => "owner",
        }
    }
    pub fn parse(s: &str) -> Option<Role> {
        match s {
            "viewer" => Some(Role::Viewer),
            "editor" => Some(Role::Editor),
            "owner" => Some(Role::Owner),
            _ => None,
        }
    }
    pub fn can_write(self) -> bool {
        self >= Role::Editor
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Registration {
    /// 知道 Relay 位址的人都能註冊。
    Open,
    /// 要有邀請（管理員的註冊邀請，或工作區邀請）。第一個使用者（管理員）不用。
    Invite,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct User {
    pub id: String,
    pub email: String,
    pub name: String,
    #[serde(rename = "isAdmin")]
    pub is_admin: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct TokenInfo {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub created: i64,
    #[serde(rename = "lastUsed")]
    pub last_used: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct RoomInfo {
    pub id: String,
    pub name: String,
    pub role: Role,
}

#[derive(Debug, Clone, Serialize)]
pub struct Member {
    #[serde(rename = "userId")]
    pub user_id: String,
    pub email: String,
    pub name: String,
    pub role: Role,
}

#[derive(Debug, Clone, Serialize)]
pub struct DocShare {
    #[serde(rename = "userId")]
    pub user_id: String,
    pub email: String,
    pub name: String,
    pub role: Role,
}

#[derive(Debug, Clone, Serialize)]
pub struct DocShares {
    pub users: Vec<DocShare>,
    /// 分享連結開著的話，連結給的權限。連結本身只有建立時看得到。
    pub link: Option<Role>,
}

#[derive(Debug, Clone, Serialize)]
pub struct InviteInfo {
    pub kind: String,
    /// 分享連結（kind = doc）：分享的是哪個節點。
    #[serde(rename = "docId")]
    pub doc_id: Option<String>,
    /// 分享的節點的標題（由 API 從檔案樹填入）。
    #[serde(rename = "docTitle")]
    pub doc_title: Option<String>,
    #[serde(rename = "roomId")]
    pub room_id: Option<String>,
    #[serde(rename = "roomName")]
    pub room_name: Option<String>,
    pub role: Option<Role>,
    #[serde(rename = "invitedBy")]
    pub invited_by: String,
}

/// 帳號相關的錯誤。`code` 給客戶端判斷，`message` 給人看。
#[derive(Debug, Clone, PartialEq)]
pub struct AuthError {
    pub code: &'static str,
    pub message: String,
}

impl AuthError {
    pub(crate) fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
    /// 對應的 HTTP 狀態碼。
    pub fn status(&self) -> u16 {
        match self.code {
            "unauthorized" | "bad-credentials" => 401,
            "forbidden" | "invite-required" => 403,
            "not-found" | "invite-invalid" => 404,
            "email-taken" | "last-owner" => 409,
            "rate-limited" => 429,
            "internal" => 500,
            _ => 400,
        }
    }
}

impl std::fmt::Display for AuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

pub(crate) type R<T> = Result<T, AuthError>;

pub(crate) fn db_err(e: rusqlite::Error) -> AuthError {
    AuthError::new("internal", format!("帳號資料庫錯誤：{e}"))
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

fn random_bytes<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).expect("系統沒有可用的亂數來源");
    b
}

/// 新的 token：`sd_` + 32 bytes 的 base64url。
fn new_token() -> String {
    format!("sd_{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random_bytes::<32>()))
}

pub(crate) fn random_id_bytes() -> [u8; 16] {
    random_bytes::<16>()
}

fn new_id() -> String {
    hex::encode(random_bytes::<12>())
}

/// token 的雜湊（資料庫裡存的就是這個）。
pub fn token_hash(token: &str) -> String {
    hash_token(token)
}

fn hash_token(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

fn hash_password(password: &str) -> R<String> {
    Argon2::default().hash_password(password.as_bytes()).map(|h| h.to_string()).map_err(|e| AuthError::new("internal", format!("無法處理密碼：{e}")))
}

fn verify_password(password: &str, hash: &str) -> bool {
    PasswordHash::new(hash).is_ok_and(|h| Argon2::default().verify_password(password.as_bytes(), &h).is_ok())
}

fn normalize_email(email: &str) -> String {
    email.trim().to_lowercase()
}

fn check_email(email: &str) -> R<()> {
    let ok = email.len() <= 254 && email.split_once('@').is_some_and(|(a, b)| !a.is_empty() && b.contains('.') && !b.starts_with('.') && !b.ends_with('.')) && !email.contains(char::is_whitespace);
    if ok { Ok(()) } else { Err(AuthError::new("bad-email", "email 格式不對")) }
}

fn check_password(password: &str) -> R<()> {
    if password.chars().count() < 8 {
        return Err(AuthError::new("weak-password", "密碼至少要 8 個字"));
    }
    if password.len() > 1024 {
        return Err(AuthError::new("weak-password", "密碼太長"));
    }
    Ok(())
}

fn check_name(name: &str) -> R<String> {
    let n = name.trim();
    if n.is_empty() || n.chars().count() > 60 {
        return Err(AuthError::new("bad-name", "名稱要 1 到 60 個字"));
    }
    Ok(n.to_owned())
}

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  pw_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
  hash TEXT PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  created INTEGER NOT NULL,
  last_used INTEGER NOT NULL,
  expires INTEGER
);
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS members (
  room TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  PRIMARY KEY (room, user_id)
);
CREATE TABLE IF NOT EXISTS grants (
  room TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  doc TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY (room, doc, user_id)
);
CREATE TABLE IF NOT EXISTS invites (
  hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  room TEXT,
  role TEXT,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created INTEGER NOT NULL,
  expires INTEGER NOT NULL,
  max_uses INTEGER NOT NULL,
  uses INTEGER NOT NULL DEFAULT 0
);
";

/// 權限變動：連線中的人要更新角色或被踢掉（由 Relay 轉給 WebSocket 連線）。
#[derive(Debug, Clone, PartialEq)]
pub enum Change {
    /// 某人在某個 room 的角色變了（None = 被移除）。
    Role { room: String, user_id: String, role: Option<Role> },
    /// 某人的 token 失效（登出、撤銷、改密碼）。
    Token { hash: String },
    /// room 的單篇權限變了：連線中的人重新計算能看到哪些文件。
    Grants { room: String },
    /// room 換了金鑰世代、或從明文轉成 E2EE：連線中的人要斷線重連（拿新的金鑰、改用 v3 的流程）。
    Rekey { room: String },
}

pub struct Accounts {
    conn: Mutex<Connection>,
    pub registration: Registration,
    fails: Mutex<HashMap<String, (u32, Instant)>>,
    changes: Mutex<Vec<Change>>,
}

impl Accounts {
    pub fn open(path: &Path, registration: Registration) -> Result<Self, String> {
        let conn = Connection::open(path).map_err(|e| format!("無法打開 {}：{e}", path.display()))?;
        conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;").map_err(|e| e.to_string())?;
        conn.execute_batch(SCHEMA).map_err(|e| e.to_string())?;
        // v0.12 的資料庫：invites 沒有 doc 欄位
        let has_doc: bool = conn.prepare("SELECT 1 FROM pragma_table_info('invites') WHERE name = 'doc'").and_then(|mut st| st.exists([])).map_err(|e| e.to_string())?;
        if !has_doc {
            conn.execute_batch("ALTER TABLE invites ADD COLUMN doc TEXT").map_err(|e| e.to_string())?;
        }
        crate::keys::migrate(&conn)?;
        crate::magic::migrate(&conn)?;
        Ok(Self { conn: Mutex::new(conn), registration, fails: Mutex::new(HashMap::new()), changes: Mutex::new(vec![]) })
    }

    pub(crate) fn db(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// 拿走累積的權限變動（Relay 在每次 API 呼叫之後通知連線）。
    pub fn take_changes(&self) -> Vec<Change> {
        std::mem::take(&mut *self.changes.lock().unwrap_or_else(|p| p.into_inner()))
    }

    pub(crate) fn changed(&self, c: Change) {
        self.changes.lock().unwrap_or_else(|p| p.into_inner()).push(c);
    }

    // ── 帳號 ──

    /// 用 email 找帳號（命令列用）。
    pub fn user_by_email(&self, email: &str) -> R<Option<User>> {
        Ok(self.user_by(&self.db(), "email", &normalize_email(email))?.map(|(u, _)| u))
    }

    pub fn user_count(&self) -> R<i64> {
        self.db().query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0)).map_err(db_err)
    }

    fn user_by(&self, conn: &Connection, col: &str, value: &str) -> R<Option<(User, String)>> {
        conn.query_row(&format!("SELECT id, email, name, is_admin, pw_hash FROM users WHERE {col} = ?1"), [value], |r| {
            Ok((User { id: r.get(0)?, email: r.get(1)?, name: r.get(2)?, is_admin: r.get::<_, i64>(3)? != 0 }, r.get(4)?))
        })
        .optional()
        .map_err(db_err)
    }

    /// 註冊並登入。第一個使用者是管理員；只限邀請時要有邀請（工作區邀請會順便加入那個工作區）。
    pub fn register(&self, email: &str, password: &str, name: &str, invite: Option<&str>) -> R<(User, String)> {
        let email = normalize_email(email);
        check_email(&email)?;
        check_password(password)?;
        let name = check_name(name)?;
        let pw_hash = hash_password(password)?;
        let mut conn = self.db();
        let tx = conn.transaction().map_err(db_err)?;
        let first = tx.query_row("SELECT COUNT(*) FROM users", [], |r| r.get::<_, i64>(0)).map_err(db_err)? == 0;
        let invite = match invite.map(str::trim).filter(|s| !s.is_empty()) {
            Some(code) => Some(Self::valid_invite(&tx, code)?),
            None if !first && self.registration == Registration::Invite => return Err(AuthError::new("invite-required", "這台 Relay 只限邀請註冊，請向管理員或工作區的擁有者要邀請連結")),
            None => None,
        };
        if tx.query_row("SELECT 1 FROM users WHERE email = ?1", [&email], |_| Ok(())).optional().map_err(db_err)?.is_some() {
            return Err(AuthError::new("email-taken", "這個 email 已經註冊過了"));
        }
        let user = User { id: new_id(), email, name, is_admin: first };
        tx.execute("INSERT INTO users (id, email, name, pw_hash, is_admin, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6)", params![user.id, user.email, user.name, pw_hash, first as i64, now_ms()])
            .map_err(db_err)?;
        if let Some((hash, room, role, doc)) = invite {
            Self::use_invite(&tx, &hash, &user.id, room.as_deref(), role, doc.as_deref())?;
        }
        let token = Self::issue(&tx, &user.id, "session", "")?;
        tx.commit().map_err(db_err)?;
        Ok((user, token))
    }

    /// 登入。失敗太多次會暫時擋下（每個 email + 來源）。
    pub fn login(&self, email: &str, password: &str, source: &str) -> R<(User, String)> {
        let email = normalize_email(email);
        let key = format!("{email}|{source}");
        {
            let mut fails = self.fails.lock().unwrap_or_else(|p| p.into_inner());
            fails.retain(|_, (_, t)| t.elapsed() < Duration::from_secs(60));
            if fails.get(&key).is_some_and(|(n, _)| *n >= LOGIN_FAILS_PER_MINUTE) {
                return Err(AuthError::new("rate-limited", "登入失敗太多次，請一分鐘後再試"));
            }
        }
        let conn = self.db();
        let found = self.user_by(&conn, "email", &email)?;
        // 沒有這個帳號時也算一次密碼，回應時間不會透露帳號存不存在
        let ok = match &found {
            Some((_, hash)) => verify_password(password, hash),
            None => {
                static DUMMY: std::sync::OnceLock<String> = std::sync::OnceLock::new();
                let _ = verify_password(password, DUMMY.get_or_init(|| hash_password("not-a-real-password").unwrap_or_default()));
                false
            }
        };
        let Some((user, _)) = found.filter(|_| ok) else {
            let mut fails = self.fails.lock().unwrap_or_else(|p| p.into_inner());
            let e = fails.entry(key).or_insert((0, Instant::now()));
            e.0 += 1;
            return Err(AuthError::new("bad-credentials", "email 或密碼不對"));
        };
        let token = Self::issue(&conn, &user.id, "session", "")?;
        Ok((user, token))
    }

    pub(crate) fn issue_session(conn: &Connection, user_id: &str) -> R<String> {
        Self::issue(conn, user_id, "session", "")
    }

    pub(crate) fn user_by_id(conn: &Connection, id: &str) -> R<User> {
        conn.query_row("SELECT id, email, name, is_admin FROM users WHERE id = ?1", [id], |r| {
            Ok(User { id: r.get(0)?, email: r.get(1)?, name: r.get(2)?, is_admin: r.get::<_, i64>(3)? != 0 })
        })
        .map_err(db_err)
    }

    fn issue(conn: &Connection, user_id: &str, kind: &str, label: &str) -> R<String> {
        let token = new_token();
        let now = now_ms();
        let expires = (kind == "session").then_some(now + SESSION_TTL_MS);
        conn.execute(
            "INSERT INTO tokens (hash, id, user_id, kind, label, created, last_used, expires) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7)",
            params![hash_token(&token), new_id(), user_id, kind, label, now, expires],
        )
        .map_err(db_err)?;
        Ok(token)
    }

    /// token 對應的使用者（過期或撤銷的回 None）。session 每次使用都延長期限。
    pub fn authenticate(&self, token: &str) -> Option<User> {
        let hash = hash_token(token.trim());
        let conn = self.db();
        let now = now_ms();
        let row: Option<(String, String, Option<i64>)> = conn
            .query_row("SELECT user_id, kind, expires FROM tokens WHERE hash = ?1", [&hash], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .optional()
            .ok()
            .flatten();
        let (user_id, kind, expires) = row?;
        if expires.is_some_and(|e| e < now) {
            let _ = conn.execute("DELETE FROM tokens WHERE hash = ?1", [&hash]);
            return None;
        }
        let expires = if kind == "session" { Some(now + SESSION_TTL_MS) } else { expires };
        let _ = conn.execute("UPDATE tokens SET last_used = ?1, expires = ?2 WHERE hash = ?3", params![now, expires, hash]);
        self.user_by(&conn, "id", &user_id).ok().flatten().map(|(u, _)| u)
    }

    pub fn logout(&self, token: &str) -> R<()> {
        let hash = hash_token(token.trim());
        self.db().execute("DELETE FROM tokens WHERE hash = ?1", [&hash]).map_err(db_err)?;
        self.changed(Change::Token { hash });
        Ok(())
    }

    /// 個人存取 token（給 MCP 之類的工具）。回傳 (資訊, token)；token 只有這一次看得到。
    pub fn create_pat(&self, user: &User, label: &str) -> R<(TokenInfo, String)> {
        let label = label.trim();
        if label.is_empty() || label.chars().count() > 60 {
            return Err(AuthError::new("bad-label", "token 的名稱要 1 到 60 個字"));
        }
        let conn = self.db();
        let token = Self::issue(&conn, &user.id, "pat", label)?;
        let info = conn
            .query_row("SELECT id, kind, label, created, last_used FROM tokens WHERE hash = ?1", [hash_token(&token)], |r| {
                Ok(TokenInfo { id: r.get(0)?, kind: r.get(1)?, label: r.get(2)?, created: r.get(3)?, last_used: r.get(4)? })
            })
            .map_err(db_err)?;
        Ok((info, token))
    }

    pub fn list_tokens(&self, user: &User) -> R<Vec<TokenInfo>> {
        let conn = self.db();
        let mut st = conn.prepare("SELECT id, kind, label, created, last_used FROM tokens WHERE user_id = ?1 AND kind = 'pat' ORDER BY created").map_err(db_err)?;
        let rows = st
            .query_map([&user.id], |r| Ok(TokenInfo { id: r.get(0)?, kind: r.get(1)?, label: r.get(2)?, created: r.get(3)?, last_used: r.get(4)? }))
            .map_err(db_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(db_err)?;
        Ok(rows)
    }

    pub fn revoke_token(&self, user: &User, id: &str) -> R<()> {
        let conn = self.db();
        let hash: Option<String> = conn.query_row("SELECT hash FROM tokens WHERE id = ?1 AND user_id = ?2", [id, &user.id], |r| r.get(0)).optional().map_err(db_err)?;
        let Some(hash) = hash else { return Err(AuthError::new("not-found", "沒有這個 token")) };
        conn.execute("DELETE FROM tokens WHERE hash = ?1", [&hash]).map_err(db_err)?;
        // 給這個 token（MCP 之類的工具）的金鑰也作廢；拿過工作區金鑰的 room 要換一代
        crate::keys::drop_token_key(&conn, &user.id, id)?;
        self.changed(Change::Token { hash });
        Ok(())
    }

    /// 管理員救援用：換成新的臨時密碼並登出所有裝置。回傳臨時密碼。
    pub fn reset_password(&self, email: &str) -> R<String> {
        let email = normalize_email(email);
        let password = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random_bytes::<12>());
        let hash = hash_password(&password)?;
        let conn = self.db();
        let Some((user, _)) = self.user_by(&conn, "email", &email)? else { return Err(AuthError::new("not-found", "沒有這個帳號")) };
        conn.execute("UPDATE users SET pw_hash = ?1 WHERE id = ?2", params![hash, user.id]).map_err(db_err)?;
        conn.execute("DELETE FROM tokens WHERE user_id = ?1 AND kind = 'session'", [&user.id]).map_err(db_err)?;
        Ok(password)
    }

    pub fn change_password(&self, user: &User, current: &str, new: &str, keep_token: &str) -> R<()> {
        check_password(new)?;
        let conn = self.db();
        let Some((_, hash)) = self.user_by(&conn, "id", &user.id)? else { return Err(AuthError::new("not-found", "沒有這個帳號")) };
        if !verify_password(current, &hash) {
            return Err(AuthError::new("bad-credentials", "目前的密碼不對"));
        }
        conn.execute("UPDATE users SET pw_hash = ?1 WHERE id = ?2", params![hash_password(new)?, user.id]).map_err(db_err)?;
        // 其他裝置的 session 都登出（這台保留）
        let keep = hash_token(keep_token);
        let mut st = conn.prepare("SELECT hash FROM tokens WHERE user_id = ?1 AND kind = 'session' AND hash != ?2").map_err(db_err)?;
        let others: Vec<String> = st.query_map([&user.id, &keep], |r| r.get(0)).map_err(db_err)?.collect::<Result<_, _>>().map_err(db_err)?;
        conn.execute("DELETE FROM tokens WHERE user_id = ?1 AND kind = 'session' AND hash != ?2", [&user.id, &keep]).map_err(db_err)?;
        for hash in others {
            self.changed(Change::Token { hash });
        }
        Ok(())
    }

    pub fn rename_user(&self, user: &User, name: &str) -> R<User> {
        let name = check_name(name)?;
        self.db().execute("UPDATE users SET name = ?1 WHERE id = ?2", params![name, user.id]).map_err(db_err)?;
        Ok(User { name, ..user.clone() })
    }

    // ── 工作區（room） ──

    pub(crate) fn role_in(conn: &Connection, room: &str, user_id: &str) -> R<Option<Role>> {
        let r: Option<String> = conn.query_row("SELECT role FROM members WHERE room = ?1 AND user_id = ?2", [room, user_id], |r| r.get(0)).optional().map_err(db_err)?;
        Ok(r.and_then(|s| Role::parse(&s)))
    }

    /// 使用者在 room 的角色。room 還沒有主人時，這個使用者成為 owner（= 建立這個工作區）。
    pub fn access(&self, room: &str, user: &User) -> R<Role> {
        let mut conn = self.db();
        let tx = conn.transaction().map_err(db_err)?;
        let exists = tx.query_row("SELECT 1 FROM rooms WHERE id = ?1", [room], |_| Ok(())).optional().map_err(db_err)?.is_some();
        if !exists {
            tx.execute("INSERT INTO rooms (id, name, created) VALUES (?1, '', ?2)", params![room, now_ms()]).map_err(db_err)?;
            tx.execute("INSERT INTO members (room, user_id, role) VALUES (?1, ?2, 'owner')", params![room, user.id]).map_err(db_err)?;
            tx.commit().map_err(db_err)?;
            return Ok(Role::Owner);
        }
        Self::role_in(&tx, room, &user.id)?.ok_or_else(|| AuthError::new("forbidden", "你不是這個工作區的成員，請向擁有者要邀請連結"))
    }

    /// 只查角色，不會認領（給 HTTP API 判斷權限）。
    pub fn role(&self, room: &str, user: &User) -> R<Option<Role>> {
        Self::role_in(&self.db(), room, &user.id)
    }

    pub(crate) fn require(&self, room: &str, user: &User, at_least: Role) -> R<Role> {
        match self.role(room, user)? {
            Some(r) if r >= at_least => Ok(r),
            Some(_) => Err(AuthError::new("forbidden", format!("需要 {} 以上的權限", at_least.as_str()))),
            None => Err(AuthError::new("forbidden", "你不是這個工作區的成員")),
        }
    }

    pub fn rooms_for(&self, user: &User) -> R<Vec<RoomInfo>> {
        let conn = self.db();
        let mut st = conn.prepare("SELECT r.id, r.name, m.role FROM members m JOIN rooms r ON r.id = m.room WHERE m.user_id = ?1 ORDER BY r.created").map_err(db_err)?;
        let rows = st
            .query_map([&user.id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
            .map_err(db_err)?
            .filter_map(|r| r.ok())
            .filter_map(|(id, name, role)| Role::parse(&role).map(|role| RoomInfo { id, name, role }))
            .collect();
        Ok(rows)
    }

    pub fn rename_room(&self, room: &str, user: &User, name: &str) -> R<()> {
        self.require(room, user, Role::Editor)?;
        let name: String = name.trim().chars().take(120).collect();
        self.db().execute("UPDATE rooms SET name = ?1 WHERE id = ?2", params![name, room]).map_err(db_err)?;
        Ok(())
    }

    pub fn members(&self, room: &str, user: &User) -> R<Vec<Member>> {
        self.require(room, user, Role::Viewer)?;
        let conn = self.db();
        let mut st = conn
            .prepare("SELECT u.id, u.email, u.name, m.role FROM members m JOIN users u ON u.id = m.user_id WHERE m.room = ?1 ORDER BY u.name, u.email")
            .map_err(db_err)?;
        let rows = st
            .query_map([room], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?)))
            .map_err(db_err)?
            .filter_map(|r| r.ok())
            .filter_map(|(user_id, email, name, role)| Role::parse(&role).map(|role| Member { user_id, email, name, role }))
            .collect();
        Ok(rows)
    }

    fn owners(conn: &Connection, room: &str) -> R<i64> {
        conn.query_row("SELECT COUNT(*) FROM members WHERE room = ?1 AND role = 'owner'", [room], |r| r.get(0)).map_err(db_err)
    }

    /// 改成員的角色（只有 owner 能改）。不能把最後一位 owner 改掉。
    pub fn set_role(&self, room: &str, actor: &User, user_id: &str, role: Role) -> R<()> {
        self.require(room, actor, Role::Owner)?;
        let conn = self.db();
        let Some(current) = Self::role_in(&conn, room, user_id)? else { return Err(AuthError::new("not-found", "這個人不是成員")) };
        if current == Role::Owner && role != Role::Owner && Self::owners(&conn, room)? <= 1 {
            return Err(AuthError::new("last-owner", "工作區至少要有一位擁有者"));
        }
        conn.execute("UPDATE members SET role = ?1 WHERE room = ?2 AND user_id = ?3", params![role.as_str(), room, user_id]).map_err(db_err)?;
        self.changed(Change::Role { room: room.into(), user_id: user_id.into(), role: Some(role) });
        Ok(())
    }

    /// 移除成員（owner 可以移除別人；每個人都可以自己離開）。不能移除最後一位 owner。
    pub fn remove_member(&self, room: &str, actor: &User, user_id: &str) -> R<()> {
        if actor.id != user_id {
            self.require(room, actor, Role::Owner)?;
        }
        let conn = self.db();
        let Some(current) = Self::role_in(&conn, room, user_id)? else { return Err(AuthError::new("not-found", "這個人不是成員")) };
        if current == Role::Owner && Self::owners(&conn, room)? <= 1 {
            return Err(AuthError::new("last-owner", "工作區至少要有一位擁有者"));
        }
        conn.execute("DELETE FROM members WHERE room = ?1 AND user_id = ?2", [room, user_id]).map_err(db_err)?;
        // E2EE：他手上還有工作區金鑰，擁有者的 App 看到 rotate 會換一代
        crate::keys::mark_rotate(&conn, room)?;
        self.changed(Change::Role { room: room.into(), user_id: user_id.into(), role: None });
        Ok(())
    }

    // ── 邀請 ──

    /// 工作區邀請（只有 owner 能發，可以指定任何角色）。回傳邀請碼。
    pub fn create_room_invite(&self, room: &str, actor: &User, role: Role, max_uses: i64) -> R<String> {
        self.require(room, actor, Role::Owner)?;
        self.create_invite("workspace", Some(room), Some(role), actor, max_uses)
    }

    /// 註冊邀請（只有管理員能發）。
    pub fn create_register_invite(&self, actor: &User, max_uses: i64) -> R<String> {
        if !actor.is_admin {
            return Err(AuthError::new("forbidden", "只有管理員能發註冊邀請"));
        }
        self.create_invite("register", None, None, actor, max_uses)
    }

    fn create_invite(&self, kind: &str, room: Option<&str>, role: Option<Role>, actor: &User, max_uses: i64) -> R<String> {
        let code = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random_bytes::<18>());
        let now = now_ms();
        self.db()
            .execute(
                "INSERT INTO invites (hash, kind, room, role, created_by, created, expires, max_uses) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![hash_token(&code), kind, room, role.map(Role::as_str), actor.id, now, now + INVITE_TTL_MS, max_uses.clamp(1, 1000)],
            )
            .map_err(db_err)?;
        Ok(code)
    }

    /// 還能用的邀請：(hash, room, role, doc)。
    pub(crate) fn valid_invite(conn: &Connection, code: &str) -> R<(String, Option<String>, Option<Role>, Option<String>)> {
        let hash = hash_token(code.trim());
        let row: Option<(Option<String>, Option<String>, i64, i64, i64, Option<String>)> = conn
            .query_row("SELECT room, role, expires, max_uses, uses, doc FROM invites WHERE hash = ?1", [&hash], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?))
            })
            .optional()
            .map_err(db_err)?;
        match row {
            Some((room, role, expires, max, uses, doc)) if expires >= now_ms() && uses < max => Ok((hash, room, role.and_then(|r| Role::parse(&r)), doc)),
            _ => Err(AuthError::new("invite-invalid", "邀請連結無效或已過期")),
        }
    }

    fn use_invite(conn: &Connection, hash: &str, user_id: &str, room: Option<&str>, role: Option<Role>, doc: Option<&str>) -> R<()> {
        conn.execute("UPDATE invites SET uses = uses + 1 WHERE hash = ?1", [hash]).map_err(db_err)?;
        if let (Some(room), Some(role), Some(doc)) = (room, role, doc) {
            // 分享連結：變成這一頁的 grant（已經有的話保留比較高的）
            return Self::put_grant(conn, room, doc, user_id, role, user_id);
        }
        if let (Some(room), Some(role)) = (room, role) {
            // 已經是成員：保留比較高的角色
            let current = Self::role_in(conn, room, user_id)?;
            if current.is_none_or(|c| c < role) {
                conn.execute("INSERT INTO members (room, user_id, role) VALUES (?1, ?2, ?3) ON CONFLICT (room, user_id) DO UPDATE SET role = excluded.role", params![room, user_id, role.as_str()])
                    .map_err(db_err)?;
            }
        }
        Ok(())
    }

    pub fn invite_info(&self, code: &str) -> R<InviteInfo> {
        let conn = self.db();
        let (hash, room, role, doc) = Self::valid_invite(&conn, code)?;
        let (kind, invited_by): (String, String) = conn
            .query_row("SELECT i.kind, u.name FROM invites i JOIN users u ON u.id = i.created_by WHERE i.hash = ?1", [&hash], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(db_err)?;
        let room_name = match &room {
            Some(id) => conn.query_row("SELECT name FROM rooms WHERE id = ?1", [id], |r| r.get(0)).optional().map_err(db_err)?,
            None => None,
        };
        Ok(InviteInfo { kind, doc_id: doc, doc_title: None, room_id: room, room_name, role, invited_by })
    }

    /// 已經登入的人接受工作區邀請。回傳加入的工作區。
    pub fn accept_invite(&self, code: &str, user: &User) -> R<Option<RoomInfo>> {
        let mut conn = self.db();
        let tx = conn.transaction().map_err(db_err)?;
        let (hash, room, role, doc) = Self::valid_invite(&tx, code)?;
        Self::use_invite(&tx, &hash, &user.id, room.as_deref(), role, doc.as_deref())?;
        let info = match &room {
            Some(id) => {
                let name: String = tx.query_row("SELECT name FROM rooms WHERE id = ?1", [id], |r| r.get(0)).map_err(db_err)?;
                // 分享連結：顯示這一頁的權限（是成員的話取高的）
                let role = Self::role_in(&tx, id, &user.id)?.max(role.filter(|_| doc.is_some())).unwrap_or(Role::Viewer);
                Some(RoomInfo { id: id.clone(), name, role })
            }
            None => None,
        };
        tx.commit().map_err(db_err)?;
        if let Some(r) = &info {
            if doc.is_some() {
                self.changed(Change::Grants { room: r.id.clone() });
            } else {
                self.changed(Change::Role { room: r.id.clone(), user_id: user.id.clone(), role: Some(r.role) });
            }
        }
        Ok(info)
    }

    // ── 單篇權限（grants）和分享連結 ──

    fn put_grant(conn: &Connection, room: &str, doc: &str, user_id: &str, role: Role, by: &str) -> R<()> {
        let current: Option<String> = conn.query_row("SELECT role FROM grants WHERE room = ?1 AND doc = ?2 AND user_id = ?3", [room, doc, user_id], |r| r.get(0)).optional().map_err(db_err)?;
        if current.and_then(|c| Role::parse(&c)).is_some_and(|c| c >= role) {
            return Ok(());
        }
        conn.execute(
            "INSERT INTO grants (room, doc, user_id, role, created_by, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT (room, doc, user_id) DO UPDATE SET role = excluded.role",
            params![room, doc, user_id, role.as_str(), by, now_ms()],
        )
        .map_err(db_err)?;
        Ok(())
    }

    /// 某人在 room 裡的單篇權限：(節點 ID, 角色)。
    pub fn grants_for(&self, room: &str, user_id: &str) -> R<Vec<(String, Role)>> {
        let conn = self.db();
        let mut st = conn.prepare("SELECT doc, role FROM grants WHERE room = ?1 AND user_id = ?2").map_err(db_err)?;
        let rows = st
            .query_map([room, user_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(db_err)?
            .filter_map(|r| r.ok())
            .filter_map(|(d, r)| Role::parse(&r).map(|r| (d, r)))
            .collect();
        Ok(rows)
    }

    /// 連線用：工作區角色（room 還沒有主人時由他認領）和單篇權限。兩個都沒有就不能進。
    pub fn access_full(&self, room: &str, user: &User) -> R<(Option<Role>, Vec<(String, Role)>)> {
        let role = match self.access(room, user) {
            Ok(r) => Some(r),
            Err(e) if e.code == "forbidden" => None,
            Err(e) => return Err(e),
        };
        let grants = self.grants_for(room, &user.id)?;
        if role.is_none() && grants.is_empty() {
            return Err(AuthError::new("forbidden", "你不是這個工作區的成員，也沒有分享給你的頁面"));
        }
        Ok((role, grants))
    }

    /// 某一頁分享給了誰（只有 owner 看得到）。
    pub fn doc_shares(&self, room: &str, actor: &User, doc: &str) -> R<DocShares> {
        self.require(room, actor, Role::Owner)?;
        let conn = self.db();
        let mut st = conn
            .prepare("SELECT u.id, u.email, u.name, g.role FROM grants g JOIN users u ON u.id = g.user_id WHERE g.room = ?1 AND g.doc = ?2 ORDER BY u.name, u.email")
            .map_err(db_err)?;
        let users = st
            .query_map([room, doc], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?)))
            .map_err(db_err)?
            .filter_map(|r| r.ok())
            .filter_map(|(user_id, email, name, role)| Role::parse(&role).map(|role| DocShare { user_id, email, name, role }))
            .collect();
        let link: Option<String> = conn
            .query_row("SELECT role FROM invites WHERE kind = 'doc' AND room = ?1 AND doc = ?2 AND expires >= ?3 ORDER BY created DESC LIMIT 1", params![room, doc, now_ms()], |r| r.get(0))
            .optional()
            .map_err(db_err)?;
        Ok(DocShares { users, link: link.and_then(|r| Role::parse(&r)) })
    }

    /// 把某一頁分享給已經註冊的人（只有 owner 能分享；owner 不能透過分享給出 owner）。
    pub fn share_doc(&self, room: &str, actor: &User, doc: &str, email: &str, role: Role) -> R<DocShare> {
        self.require(room, actor, Role::Owner)?;
        if role == Role::Owner {
            return Err(AuthError::new("bad-role", "單篇分享只能給可編輯或只能檢視"));
        }
        let conn = self.db();
        let Some((user, _)) = self.user_by(&conn, "email", &normalize_email(email))? else {
            return Err(AuthError::new("not-found", "這個 email 還沒有註冊；改用分享連結，對方可以用它註冊"));
        };
        conn.execute(
            "INSERT INTO grants (room, doc, user_id, role, created_by, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT (room, doc, user_id) DO UPDATE SET role = excluded.role",
            params![room, doc, user.id, role.as_str(), actor.id, now_ms()],
        )
        .map_err(db_err)?;
        self.changed(Change::Grants { room: room.into() });
        Ok(DocShare { user_id: user.id, email: user.email, name: user.name, role })
    }

    pub fn unshare_doc(&self, room: &str, actor: &User, doc: &str, user_id: &str) -> R<()> {
        self.require(room, actor, Role::Owner)?;
        let conn = self.db();
        conn.execute("DELETE FROM grants WHERE room = ?1 AND doc = ?2 AND user_id = ?3", [room, doc, user_id]).map_err(db_err)?;
        // E2EE：他手上有那幾頁的金鑰，換一代
        crate::keys::mark_rotate(&conn, room)?;
        drop(conn);
        self.changed(Change::Grants { room: room.into() });
        Ok(())
    }

    /// 訪客自己退出：拿掉分享給自己的所有頁面。E2EE 的 room 要換一代金鑰（他手上有那幾頁的金鑰）。
    pub fn leave_grants(&self, room: &str, user: &User) -> R<()> {
        let conn = self.db();
        let n = conn.execute("DELETE FROM grants WHERE room = ?1 AND user_id = ?2", [room, &user.id]).map_err(db_err)?;
        if n == 0 {
            return Err(AuthError::new("not-found", "沒有分享給你的頁面"));
        }
        crate::keys::mark_rotate(&conn, room)?;
        drop(conn);
        self.changed(Change::Grants { room: room.into() });
        Ok(())
    }

    /// 開啟（或換一個新的）分享連結：舊的連結失效。連結不會過期，直到關掉。
    pub fn create_doc_link(&self, room: &str, actor: &User, doc: &str, role: Role) -> R<String> {
        self.require(room, actor, Role::Owner)?;
        if role == Role::Owner {
            return Err(AuthError::new("bad-role", "分享連結只能給可編輯或只能檢視"));
        }
        let code = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random_bytes::<18>());
        let now = now_ms();
        let conn = self.db();
        conn.execute("DELETE FROM invites WHERE kind = 'doc' AND room = ?1 AND doc = ?2", [room, doc]).map_err(db_err)?;
        // 舊連結的金鑰（E2EE）作廢：新的連結由 App 重新登記
        crate::keys::drop_link(&conn, room, doc, false)?;
        conn.execute(
            "INSERT INTO invites (hash, kind, room, role, doc, created_by, created, expires, max_uses) VALUES (?1, 'doc', ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![hash_token(&code), room, role.as_str(), doc, actor.id, now, now + 100 * 365 * 24 * 60 * 60 * 1000, i64::MAX],
        )
        .map_err(db_err)?;
        Ok(code)
    }

    /// 關掉分享連結（已經用連結加入的人不受影響，要個別移除）。
    pub fn revoke_doc_link(&self, room: &str, actor: &User, doc: &str) -> R<()> {
        self.require(room, actor, Role::Owner)?;
        let conn = self.db();
        conn.execute("DELETE FROM invites WHERE kind = 'doc' AND room = ?1 AND doc = ?2", [room, doc]).map_err(db_err)?;
        // E2EE：拿到連結的人可能已經解開過金鑰包，換一代
        crate::keys::drop_link(&conn, room, doc, true)?;
        Ok(())
    }

    /// 有頁面分享給我、但我不是成員的工作區。
    pub fn shared_rooms(&self, user: &User) -> R<Vec<(String, String)>> {
        let conn = self.db();
        let mut st = conn
            .prepare(
                "SELECT DISTINCT r.id, r.name FROM grants g JOIN rooms r ON r.id = g.room
                 WHERE g.user_id = ?1 AND NOT EXISTS (SELECT 1 FROM members m WHERE m.room = g.room AND m.user_id = ?1) ORDER BY r.created",
            )
            .map_err(db_err)?;
        let rows = st.query_map([&user.id], |r| Ok((r.get(0)?, r.get(1)?))).map_err(db_err)?.filter_map(|r| r.ok()).collect();
        Ok(rows)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn accounts(reg: Registration) -> (tempfile::TempDir, Accounts) {
        let dir = tempfile::tempdir().unwrap();
        let a = Accounts::open(&dir.path().join("accounts.db"), reg).unwrap();
        (dir, a)
    }

    #[test]
    fn first_user_is_admin_and_invite_only_needs_invite() {
        let (_d, a) = accounts(Registration::Invite);
        let (admin, token) = a.register("Admin@Example.com ", "password1", "管理員", None).unwrap();
        assert!(admin.is_admin);
        assert_eq!(admin.email, "admin@example.com");
        assert_eq!(a.authenticate(&token).unwrap().id, admin.id);

        let e = a.register("b@example.com", "password1", "B", None).unwrap_err();
        assert_eq!(e.code, "invite-required");
        let code = a.create_register_invite(&admin, 1).unwrap();
        let (b, _) = a.register("b@example.com", "password1", "B", Some(&code)).unwrap();
        assert!(!b.is_admin);
        assert_eq!(a.register("c@example.com", "password1", "C", Some(&code)).unwrap_err().code, "invite-invalid", "用完了");
        assert_eq!(a.create_register_invite(&b, 1).unwrap_err().code, "forbidden");
    }

    #[test]
    fn validation_and_duplicates() {
        let (_d, a) = accounts(Registration::Open);
        assert_eq!(a.register("not-an-email", "password1", "x", None).unwrap_err().code, "bad-email");
        assert_eq!(a.register("a@b.co", "short", "x", None).unwrap_err().code, "weak-password");
        assert_eq!(a.register("a@b.co", "password1", "  ", None).unwrap_err().code, "bad-name");
        a.register("a@b.co", "password1", "A", None).unwrap();
        assert_eq!(a.register("A@B.CO", "password2", "A2", None).unwrap_err().code, "email-taken");
    }

    #[test]
    fn login_logout_and_rate_limit() {
        let (_d, a) = accounts(Registration::Open);
        a.register("a@b.co", "password1", "A", None).unwrap();
        assert_eq!(a.login("a@b.co", "wrong-pass", "ip").unwrap_err().code, "bad-credentials");
        assert_eq!(a.login("nobody@b.co", "password1", "ip").unwrap_err().code, "bad-credentials");
        let (_, token) = a.login("A@b.co", "password1", "ip").unwrap();
        assert!(a.authenticate(&token).is_some());
        a.logout(&token).unwrap();
        assert!(a.authenticate(&token).is_none());
        for _ in 0..LOGIN_FAILS_PER_MINUTE {
            let _ = a.login("a@b.co", "wrong-pass", "ip2");
        }
        assert_eq!(a.login("a@b.co", "password1", "ip2").unwrap_err().code, "rate-limited");
        assert!(a.login("a@b.co", "password1", "ip3").is_ok(), "別的來源不受影響");
    }

    #[test]
    fn personal_access_tokens() {
        let (_d, a) = accounts(Registration::Open);
        let (u, _) = a.register("a@b.co", "password1", "A", None).unwrap();
        let (info, pat) = a.create_pat(&u, "Claude MCP").unwrap();
        assert_eq!(a.authenticate(&pat).unwrap().id, u.id);
        assert_eq!(a.list_tokens(&u).unwrap().iter().map(|t| t.label.as_str()).collect::<Vec<_>>(), ["Claude MCP"]);
        a.revoke_token(&u, &info.id).unwrap();
        assert!(a.authenticate(&pat).is_none());
        assert!(matches!(a.take_changes().as_slice(), [Change::Token { .. }]));
    }

    #[test]
    fn rooms_roles_and_invites() {
        let (_d, a) = accounts(Registration::Invite);
        let (owner, _) = a.register("o@b.co", "password1", "擁有者", None).unwrap();
        // 第一個存取的人認領 room
        assert_eq!(a.access("room-1", &owner).unwrap(), Role::Owner);
        a.rename_room("room-1", &owner, "專案").unwrap();

        // 工作區邀請也能用來註冊，並且直接加入
        let code = a.create_room_invite("room-1", &owner, Role::Editor, 5).unwrap();
        let info = a.invite_info(&code).unwrap();
        assert_eq!((info.room_name.as_deref(), info.role, info.invited_by.as_str()), (Some("專案"), Some(Role::Editor), "擁有者"));
        let (ed, _) = a.register("e@b.co", "password1", "編輯", Some(&code)).unwrap();
        assert_eq!(a.access("room-1", &ed).unwrap(), Role::Editor);
        assert_eq!(a.rooms_for(&ed).unwrap()[0].name, "專案");

        // 不是成員：不能進
        let reg = a.create_register_invite(&owner, 1).unwrap();
        let (stranger, _) = a.register("s@b.co", "password1", "路人", Some(&reg)).unwrap();
        assert_eq!(a.access("room-1", &stranger).unwrap_err().code, "forbidden");

        // 只有 owner 能改角色；不能拿掉最後一位 owner
        assert_eq!(a.set_role("room-1", &ed, &owner.id, Role::Viewer).unwrap_err().code, "forbidden");
        a.set_role("room-1", &owner, &ed.id, Role::Viewer).unwrap();
        assert_eq!(a.access("room-1", &ed).unwrap(), Role::Viewer);
        assert_eq!(a.set_role("room-1", &owner, &owner.id, Role::Editor).unwrap_err().code, "last-owner");
        assert_eq!(a.remove_member("room-1", &owner, &owner.id).unwrap_err().code, "last-owner");
        a.remove_member("room-1", &owner, &ed.id).unwrap();
        assert_eq!(a.access("room-1", &ed).unwrap_err().code, "forbidden");
        let changes = a.take_changes();
        assert_eq!(changes.last(), Some(&Change::Role { room: "room-1".into(), user_id: ed.id.clone(), role: None }));

        // 接受邀請：已經是成員時保留比較高的角色
        let viewer_invite = a.create_room_invite("room-1", &owner, Role::Viewer, 5).unwrap();
        a.accept_invite(&viewer_invite, &owner).unwrap();
        assert_eq!(a.access("room-1", &owner).unwrap(), Role::Owner);
        assert_eq!(a.accept_invite(&viewer_invite, &stranger).unwrap().unwrap().role, Role::Viewer);
    }

    #[test]
    fn password_reset_and_change() {
        let (_d, a) = accounts(Registration::Open);
        let (u, t1) = a.register("a@b.co", "password1", "A", None).unwrap();
        let (_, t2) = a.login("a@b.co", "password1", "x").unwrap();
        a.change_password(&u, "password1", "password2", &t1).unwrap();
        assert!(a.authenticate(&t1).is_some(), "這台保留");
        assert!(a.authenticate(&t2).is_none(), "其他裝置登出");
        let temp = a.reset_password("a@b.co").unwrap();
        assert!(a.authenticate(&t1).is_none());
        assert!(a.login("a@b.co", &temp, "x").is_ok());
    }
}
