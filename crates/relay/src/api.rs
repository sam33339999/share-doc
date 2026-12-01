//! 帳號和權限的 HTTP API（`/api/...`，JSON）。登入之後的請求帶 `Authorization: Bearer <token>`。
//!
//! 錯誤一律回 `{"error": <code>, "message": <給人看的訊息>}`，狀態碼見 [`AuthError::status`]。

use std::net::SocketAddr;
use std::sync::Arc;

use axum::extract::{ConnectInfo, Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::auth::{AuthError, Registration, Role, User};
use crate::{signed_in, Relay};

pub fn routes() -> Router<Arc<Relay>> {
    Router::new()
        .route("/api", get(info))
        .route("/api/register", post(register))
        .route("/api/login", post(login))
        .route("/api/logout", post(logout))
        .route("/api/me", get(me).patch(update_me))
        .route("/api/me/password", post(change_password))
        .route("/api/tokens", get(list_tokens).post(create_token))
        .route("/api/tokens/{id}", delete(revoke_token))
        .route("/api/rooms", get(rooms))
        .route("/api/rooms/{room}", patch(rename_room))
        .route("/api/rooms/{room}/members", get(members))
        .route("/api/rooms/{room}/members/{user}", patch(set_role).delete(remove_member))
        .route("/api/rooms/{room}/invites", post(room_invite))
        .route("/api/invites/{code}", get(invite_info))
        .route("/api/invites/{code}/accept", post(accept_invite))
        .route("/api/admin/invites", post(register_invite))
        .route("/api/shared", get(shared_rooms))
        .route("/api/rooms/{room}/shared", get(shared_nodes).delete(leave_shared))
        .route("/api/rooms/{room}/docs/{doc}/share", get(doc_shares).post(share_doc))
        .route("/api/rooms/{room}/docs/{doc}/share/{user}", delete(unshare_doc))
        .route("/api/rooms/{room}/docs/{doc}/link", post(create_link).delete(revoke_link))
        .route("/invite/{code}", get(invite_page))
        .route("/api/login/magic", post(magic_start))
        .route("/api/login/magic/poll", post(magic_poll))
        .route("/login/{code}", get(magic_page).post(magic_approve))
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// 在瀏覽器打開邀請連結時的說明頁：邀請要在 App 裡用。
async fn invite_page(State(relay): State<Arc<Relay>>, Path(code): Path<String>) -> Response {
    let detail = match run(&relay, move |r| r.accounts.invite_info(&code)).await {
        Ok(i) if i.doc_id.is_some() => format!("{} 分享了一頁給你（{}）。", escape(&i.invited_by), i.role.map_or("", Role::as_str)),
        Ok(i) => match (&i.room_name, i.role) {
            (Some(room), Some(role)) => format!("{} 邀請你加入「{}」（{}）。", escape(&i.invited_by), escape(if room.is_empty() { "未命名的工作區" } else { room }), role.as_str()),
            _ => format!("{} 邀請你註冊這台 Relay。", escape(&i.invited_by)),
        },
        Err(e) => escape(&e.message),
    };
    let html = format!(
        "<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width\"><title>share-doc 邀請</title>\
         <body style=\"font-family:system-ui,sans-serif;max-width:36rem;margin:4rem auto;padding:0 1rem;line-height:1.7\">\
         <h1 style=\"font-size:1.4rem\">share-doc 邀請</h1><p>{detail}</p>\
         <p>打開 share-doc，在左上角的工作區選單選「加入 Relay 上的工作區」，貼上這個網址。沒有帳號的話可以在那裡直接註冊。</p></body>"
    );
    ([(axum::http::header::CONTENT_TYPE, "text/html; charset=utf-8")], html).into_response()
}

// ── Magic link 登入（見 magic.rs） ──

#[derive(Deserialize)]
struct MagicBody {
    email: String,
}

/// 連結的網址：設定了對外網址就用它，不然用請求的 Host（反向代理要帶 X-Forwarded-Proto）。
fn public_base(relay: &Relay, headers: &HeaderMap) -> String {
    if let Some(u) = relay.public_url() {
        return u;
    }
    let host = headers.get(axum::http::header::HOST).and_then(|v| v.to_str().ok()).unwrap_or("127.0.0.1");
    let proto = headers.get("x-forwarded-proto").and_then(|v| v.to_str().ok()).unwrap_or("http");
    format!("{proto}://{host}")
}

async fn magic_start(State(relay): State<Arc<Relay>>, headers: HeaderMap, Json(b): Json<MagicBody>) -> Response {
    let Some(mailer) = relay.mailer() else {
        return error(&AuthError { code: "magic-disabled", message: "這台 Relay 沒有設定寄信，不能用 email 連結登入".into() });
    };
    let base = public_base(&relay, &headers);
    reply(
        run(&relay, move |r| {
            let req = r.accounts.magic_start(&b.email)?;
            if let Some((to, code)) = &req.send {
                mailer.send(to, &format!("{base}/login/{code}")).map_err(|e| AuthError { code: "mail-failed", message: format!("寄信失敗：{e}") })?;
            }
            Ok(json!({ "id": req.id, "poll": req.poll }))
        })
        .await,
    )
}

#[derive(Deserialize)]
struct PollBody {
    id: String,
    poll: String,
}

async fn magic_poll(State(relay): State<Arc<Relay>>, Json(b): Json<PollBody>) -> Response {
    reply(
        run(&relay, move |r| {
            Ok(match r.accounts.magic_poll(&b.id, &b.poll)? {
                Some((user, token)) => session(user, token),
                None => json!({ "pending": true }),
            })
        })
        .await,
    )
}

fn magic_html(body: &str) -> Response {
    let html = format!(
        "<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width\"><title>登入 share-doc</title>\
         <body style=\"font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.7\">\
         <h1 style=\"font-size:1.4rem\">登入 share-doc</h1>{body}</body>"
    );
    ([(axum::http::header::CONTENT_TYPE, "text/html; charset=utf-8")], html).into_response()
}

/// 信裡的連結：先顯示按鈕（GET 不改任何東西，信箱的連結掃描不會誤觸）。
async fn magic_page(State(relay): State<Arc<Relay>>, Path(code): Path<String>) -> Response {
    let valid = run(&relay, move |r| r.accounts.magic_valid(&code)).await.unwrap_or(false);
    if !valid {
        return magic_html("<p>這個登入連結無效或已經過期，請在 App 重新要求。</p>");
    }
    magic_html(
        "<p>按下按鈕，在 App 裡登入。</p><form method=post><button style=\"font-size:1.1rem;padding:.5rem 1.2rem\" data-testid=magic-approve>登入 share-doc</button></form>",
    )
}

async fn magic_approve(State(relay): State<Arc<Relay>>, Path(code): Path<String>) -> Response {
    match run(&relay, move |r| r.accounts.magic_approve(&code)).await {
        Ok(()) => magic_html("<p data-testid=magic-done>已經登入，可以回到 App 了。這個分頁可以關掉。</p>"),
        Err(e) => magic_html(&format!("<p>{}</p>", escape(&e.message))),
    }
}

pub fn error(e: &AuthError) -> Response {
    let status = StatusCode::from_u16(e.status()).unwrap_or(StatusCode::BAD_REQUEST);
    (status, Json(json!({ "error": e.code, "message": e.message }))).into_response()
}

fn reply<T: serde::Serialize>(r: Result<T, AuthError>) -> Response {
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => error(&e),
    }
}

/// 帳號資料庫的操作（SQLite、Argon2 都是同步的）放到 blocking 執行緒；做完通知連線中的人權限有沒有變。
async fn run<T: Send + 'static>(relay: &Arc<Relay>, f: impl FnOnce(&Relay) -> Result<T, AuthError> + Send + 'static) -> Result<T, AuthError> {
    let r = relay.clone();
    let out = tokio::task::spawn_blocking(move || {
        let out = f(&r);
        r.notify();
        out
    })
    .await
    .map_err(|e| AuthError { code: "internal", message: e.to_string() })?;
    out
}

/// 需要登入的 API：拿到使用者和 token 才執行。
async fn authed<T: serde::Serialize + Send + 'static>(
    relay: Arc<Relay>,
    headers: &HeaderMap,
    f: impl FnOnce(&Relay, User, String) -> Result<T, AuthError> + Send + 'static,
) -> Response {
    let (user, token) = match signed_in(&relay, headers) {
        Ok(u) => u,
        Err(r) => return r,
    };
    reply(run(&relay, move |r| f(r, user, token)).await)
}

fn session(user: User, token: String) -> Value {
    json!({ "token": token, "user": user })
}

/// 這台 Relay 的基本資訊（不用登入）：註冊模式、是不是還沒有任何帳號（第一個註冊的會是管理員）。
async fn info(State(relay): State<Arc<Relay>>) -> Response {
    let users = relay.accounts.user_count().unwrap_or(0);
    Json(json!({
        "version": env!("CARGO_PKG_VERSION"),
        "protocol": sd_core::sync::PROTOCOL_VERSION,
        "registration": match relay.accounts.registration { Registration::Open => "open", Registration::Invite => "invite" },
        "hasUsers": users > 0,
        "magicLink": relay.mailer().is_some(),
    }))
    .into_response()
}

#[derive(Deserialize)]
struct RegisterBody {
    email: String,
    password: String,
    name: String,
    invite: Option<String>,
}

async fn register(State(relay): State<Arc<Relay>>, Json(b): Json<RegisterBody>) -> Response {
    reply(run(&relay, move |r| r.accounts.register(&b.email, &b.password, &b.name, b.invite.as_deref())).await.map(|(u, t)| session(u, t)))
}

#[derive(Deserialize)]
struct LoginBody {
    email: String,
    password: String,
}

async fn login(State(relay): State<Arc<Relay>>, ConnectInfo(addr): ConnectInfo<SocketAddr>, Json(b): Json<LoginBody>) -> Response {
    let source = addr.ip().to_string();
    reply(run(&relay, move |r| r.accounts.login(&b.email, &b.password, &source)).await.map(|(u, t)| session(u, t)))
}

async fn logout(State(relay): State<Arc<Relay>>, headers: HeaderMap) -> Response {
    authed(relay, &headers, |r, _, token| r.accounts.logout(&token).map(|_| json!({}))).await
}

async fn me(State(relay): State<Arc<Relay>>, headers: HeaderMap) -> Response {
    authed(relay, &headers, |_, user, _| Ok(user)).await
}

#[derive(Deserialize)]
struct UpdateMe {
    name: String,
}

async fn update_me(State(relay): State<Arc<Relay>>, headers: HeaderMap, Json(b): Json<UpdateMe>) -> Response {
    authed(relay, &headers, move |r, user, _| r.accounts.rename_user(&user, &b.name)).await
}

#[derive(Deserialize)]
struct PasswordBody {
    current: String,
    new: String,
}

async fn change_password(State(relay): State<Arc<Relay>>, headers: HeaderMap, Json(b): Json<PasswordBody>) -> Response {
    authed(relay, &headers, move |r, user, token| r.accounts.change_password(&user, &b.current, &b.new, &token).map(|_| json!({}))).await
}

async fn list_tokens(State(relay): State<Arc<Relay>>, headers: HeaderMap) -> Response {
    authed(relay, &headers, |r, user, _| r.accounts.list_tokens(&user)).await
}

#[derive(Deserialize)]
struct TokenBody {
    label: String,
}

async fn create_token(State(relay): State<Arc<Relay>>, headers: HeaderMap, Json(b): Json<TokenBody>) -> Response {
    authed(relay, &headers, move |r, user, _| r.accounts.create_pat(&user, &b.label).map(|(info, token)| json!({ "token": token, "info": info }))).await
}

async fn revoke_token(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(id): Path<String>) -> Response {
    authed(relay, &headers, move |r, user, _| r.accounts.revoke_token(&user, &id).map(|_| json!({}))).await
}

async fn rooms(State(relay): State<Arc<Relay>>, headers: HeaderMap) -> Response {
    authed(relay, &headers, |r, user, _| r.accounts.rooms_for(&user)).await
}

#[derive(Deserialize)]
struct RenameRoom {
    name: String,
}

async fn rename_room(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(room): Path<String>, Json(b): Json<RenameRoom>) -> Response {
    authed(relay, &headers, move |r, user, _| r.accounts.rename_room(&room, &user, &b.name).map(|_| json!({}))).await
}

async fn members(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(room): Path<String>) -> Response {
    authed(relay, &headers, move |r, user, _| r.accounts.members(&room, &user)).await
}

#[derive(Deserialize)]
struct RoleBody {
    role: String,
}

fn parse_role(s: &str) -> Result<Role, AuthError> {
    Role::parse(s).ok_or(AuthError { code: "bad-role", message: "角色只能是 owner、editor、viewer".into() })
}

async fn set_role(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path((room, target)): Path<(String, String)>, Json(b): Json<RoleBody>) -> Response {
    authed(relay, &headers, move |r, user, _| r.accounts.set_role(&room, &user, &target, parse_role(&b.role)?).map(|_| json!({}))).await
}

async fn remove_member(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path((room, target)): Path<(String, String)>) -> Response {
    authed(relay, &headers, move |r, user, _| r.accounts.remove_member(&room, &user, &target).map(|_| json!({}))).await
}

#[derive(Deserialize)]
struct InviteBody {
    role: Option<String>,
    #[serde(rename = "maxUses")]
    max_uses: Option<i64>,
}

async fn room_invite(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(room): Path<String>, Json(b): Json<InviteBody>) -> Response {
    authed(relay, &headers, move |r, user, _| {
        let role = parse_role(b.role.as_deref().unwrap_or("editor"))?;
        r.accounts.create_room_invite(&room, &user, role, b.max_uses.unwrap_or(20)).map(|code| json!({ "code": code }))
    })
    .await
}

async fn register_invite(State(relay): State<Arc<Relay>>, headers: HeaderMap, Json(b): Json<InviteBody>) -> Response {
    authed(relay, &headers, move |r, user, _| r.accounts.create_register_invite(&user, b.max_uses.unwrap_or(1)).map(|code| json!({ "code": code }))).await
}

async fn invite_info(State(relay): State<Arc<Relay>>, Path(code): Path<String>) -> Response {
    reply(run(&relay, move |r| with_doc_title(r, r.accounts.invite_info(&code)?)).await)
}

/// 分享連結：補上分享的頁面的標題。
fn with_doc_title(r: &Relay, mut i: crate::auth::InviteInfo) -> Result<crate::auth::InviteInfo, AuthError> {
    if let (Some(room), Some(doc)) = (&i.room_id, &i.doc_id) {
        i.doc_title = r.node(room, doc).map(|(_, t)| t);
    }
    Ok(i)
}

async fn accept_invite(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(code): Path<String>) -> Response {
    authed(relay, &headers, move |r, user, _| r.accounts.accept_invite(&code, &user).map(|room| json!({ "room": room }))).await
}

// ── 單篇分享 ──

/// 有頁面分享給我、但我不是成員的工作區。
async fn shared_rooms(State(relay): State<Arc<Relay>>, headers: HeaderMap) -> Response {
    authed(relay, &headers, |r, user, _| {
        Ok(r.accounts.shared_rooms(&user)?.into_iter().map(|(id, name)| json!({ "id": id, "name": name })).collect::<Vec<_>>())
    })
    .await
}

/// 訪客的側欄：分享給我的頁面（成員回空陣列，他們有完整的檔案樹）。
async fn shared_nodes(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(room): Path<String>) -> Response {
    authed(relay, &headers, move |r, user, _| {
        let (role, grants) = r.accounts.access_full(&room, &user)?;
        if role.is_some() {
            return Ok(json!([]));
        }
        let access = r.access_of(&room, role, &grants).map_err(|e| AuthError { code: "internal", message: e })?;
        Ok(json!(access.shared_nodes()))
    })
    .await
}

/// 訪客退出：拿掉分享給自己的所有頁面（成員退出用 `DELETE /api/rooms/{room}/members/{自己}`）。
async fn leave_shared(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(room): Path<String>) -> Response {
    authed(relay, &headers, move |r, user, _| r.accounts.leave_grants(&room, &user).map(|_| json!({}))).await
}

/// 要分享的節點一定要在檔案樹裡（不能拿任意 ID 去分享）。
fn require_node(r: &Relay, room: &str, doc: &str) -> Result<(), AuthError> {
    if r.has_node(room, doc) { Ok(()) } else { Err(AuthError { code: "not-found", message: "找不到這一頁".into() }) }
}

async fn doc_shares(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path((room, doc)): Path<(String, String)>) -> Response {
    authed(relay, &headers, move |r, user, _| r.accounts.doc_shares(&room, &user, &doc)).await
}

#[derive(Deserialize)]
struct ShareBody {
    email: String,
    role: String,
}

async fn share_doc(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path((room, doc)): Path<(String, String)>, Json(b): Json<ShareBody>) -> Response {
    authed(relay, &headers, move |r, user, _| {
        require_node(r, &room, &doc)?;
        r.accounts.share_doc(&room, &user, &doc, &b.email, parse_role(&b.role)?)
    })
    .await
}

async fn unshare_doc(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path((room, doc, target)): Path<(String, String, String)>) -> Response {
    authed(relay, &headers, move |r, user, _| r.accounts.unshare_doc(&room, &user, &doc, &target).map(|_| json!({}))).await
}

async fn create_link(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path((room, doc)): Path<(String, String)>, Json(b): Json<RoleBody>) -> Response {
    authed(relay, &headers, move |r, user, _| {
        require_node(r, &room, &doc)?;
        r.accounts.create_doc_link(&room, &user, &doc, parse_role(&b.role)?).map(|code| json!({ "code": code }))
    })
    .await
}

async fn revoke_link(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path((room, doc)): Path<(String, String)>) -> Response {
    authed(relay, &headers, move |r, user, _| r.accounts.revoke_doc_link(&room, &user, &doc).map(|_| json!({}))).await
}

