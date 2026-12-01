//! E2EE 工作區的整合測試：從明文轉換、兩個客戶端只透過密文同步、舊版客戶端被拒絕、換金鑰、加密過的 blob。

use std::time::Duration;

use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use sd_core::crypto::{self, AccountKeys};
use sd_core::e2ee::Session;
use sd_core::schema::{new_doc, note_body, NOTE_BODY};
use sd_core::sync::{auth, hello, Message};
use sd_core::{MemoryStore, Workspace};
use sd_relay::auth::Registration;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message as Ws;
use yrs::updates::decoder::Decode;
use yrs::{ReadTxn, Text, Transact};

type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

fn b64(b: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(b)
}
fn unb64(s: &str) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD.decode(s).unwrap()
}

async fn start(data: &std::path::Path) -> (String, tokio::sync::oneshot::Sender<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/sync", listener.local_addr().unwrap());
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let relay = sd_relay::Relay::new(data.to_path_buf(), Registration::Open).unwrap();
    tokio::spawn(async move {
        sd_relay::serve(listener, relay, async {
            let _ = stopped.await;
        })
        .await
        .unwrap();
    });
    (url, stop)
}

async fn http(url: &str, method: &str, path: &str, headers: &[(&str, &str)], body: &[u8]) -> (u16, Vec<u8>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let host = url.trim_start_matches("ws://").trim_end_matches("/sync").to_owned();
    let mut s = tokio::net::TcpStream::connect(&host).await.unwrap();
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\nContent-Length: {}\r\n", body.len());
    for (k, v) in headers {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    req.push_str("\r\n");
    s.write_all(req.as_bytes()).await.unwrap();
    s.write_all(body).await.unwrap();
    let mut out = vec![];
    s.read_to_end(&mut out).await.unwrap();
    let split = out.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    let head = String::from_utf8_lossy(&out[..split]).to_string();
    let status: u16 = head.split(' ').nth(1).unwrap().parse().unwrap();
    let mut body = out[split + 4..].to_vec();
    if head.to_lowercase().contains("transfer-encoding: chunked") {
        let mut plain = vec![];
        let mut rest = &body[..];
        loop {
            let nl = rest.windows(2).position(|w| w == b"\r\n").unwrap();
            let n = usize::from_str_radix(std::str::from_utf8(&rest[..nl]).unwrap().trim(), 16).unwrap();
            if n == 0 {
                break;
            }
            plain.extend_from_slice(&rest[nl + 2..nl + 2 + n]);
            rest = &rest[nl + 2 + n + 2..];
        }
        body = plain;
    }
    (status, body)
}

async fn api(url: &str, method: &str, path: &str, token: &str, body: &str) -> (u16, serde_json::Value) {
    let auth = format!("Bearer {token}");
    let (st, out) = http(url, method, path, &[("Content-Type", "application/json"), ("Authorization", &auth)], body.as_bytes()).await;
    (st, serde_json::from_slice(&out).unwrap_or(serde_json::Value::Null))
}

async fn raw(url: &str, method: &str, path: &str, token: &str, body: &[u8]) -> (u16, Vec<u8>) {
    let auth = format!("Bearer {token}");
    http(url, method, path, &[("Authorization", &auth)], body).await
}

/// 註冊，回傳 (token, 使用者 ID)。
async fn signup(url: &str, email: &str) -> (String, String) {
    let body = format!("{{\"email\":\"{email}\",\"password\":\"password1\",\"name\":\"{email}\"}}");
    let (st, out) = http(url, "POST", "/api/register", &[("Content-Type", "application/json")], body.as_bytes()).await;
    assert_eq!(st, 200, "{}", String::from_utf8_lossy(&out));
    let v: serde_json::Value = serde_json::from_slice(&out).unwrap();
    (v["token"].as_str().unwrap().to_owned(), v["user"]["id"].as_str().unwrap().to_owned())
}

fn mem() -> Workspace {
    Workspace::open(Box::new(MemoryStore::new()))
}

fn type_into(w: &mut Workspace, id: &str, text: &str) -> Vec<u8> {
    let d = new_doc();
    let state = w.load_doc(id).unwrap();
    d.transact_mut().apply_update(yrs::Update::decode_v1(&state).unwrap()).unwrap();
    let sv = d.transact().state_vector();
    let t = d.get_or_insert_text(NOTE_BODY);
    {
        let mut txn = d.transact_mut();
        let len = t.len(&txn);
        t.insert(&mut txn, len, text);
    }
    let u = d.transact().encode_state_as_update_v1(&sv);
    w.apply_update(id, &u).unwrap();
    u
}

struct Client {
    ws: Workspace,
    s: Session,
    socket: Socket,
}

impl Client {
    async fn send(&mut self, m: Message) {
        self.socket.send(Ws::binary(m.encode())).await.unwrap();
    }

    async fn recv(&mut self) -> Message {
        loop {
            match tokio::time::timeout(Duration::from_secs(5), self.socket.next()).await.expect("逾時").unwrap().unwrap() {
                Ws::Binary(b) => return Message::decode(&b).unwrap(),
                _ => continue,
            }
        }
    }

    /// 處理收到的訊息直到一段時間沒有新的。
    async fn pump(&mut self) {
        while let Ok(Some(Ok(frame))) = tokio::time::timeout(Duration::from_millis(300), self.socket.next()).await {
            let Ws::Binary(b) = frame else { continue };
            let m = Message::decode(&b).unwrap();
            if let Message::Error { code, message } = &m {
                panic!("{code}: {message}");
            }
            let o = self.s.receive(&mut self.ws, m).unwrap();
            for r in o.replies {
                self.send(r).await;
            }
        }
    }

    async fn type_text(&mut self, doc: &str, text: &str) {
        let u = type_into(&mut self.ws, doc, text);
        if let Some(m) = self.s.local(doc, &u).unwrap() {
            self.send(m).await;
        }
    }

    fn body(&mut self, doc: &str) -> String {
        note_body(self.ws.doc(doc).unwrap())
    }
}

/// 用 v3 連上 E2EE 的 room：拿金鑰、Pull。
async fn connect(url: &str, room: &str, token: &str, me: &str, keys: &AccountKeys, ws: Workspace) -> Client {
    let (_, info) = api(url, "GET", &format!("/api/rooms/{room}/e2ee"), token, "").await;
    let mut s = Session::new(room, me, AccountKeys::from_bytes(&keys.to_bytes()).unwrap(), b"");
    for w in info["mine"].as_array().unwrap() {
        s.open_workspace_key(w["generation"].as_u64().unwrap() as u32, &unb64(w["wrapped"].as_str().unwrap())).unwrap();
    }
    for sg in info["signers"].as_array().unwrap() {
        s.add_signer(sg["userId"].as_str().unwrap(), crypto::PublicKeys::from_bytes(&unb64(sg["public"].as_str().unwrap())).unwrap());
    }
    let (mut socket, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    socket.send(Ws::binary(hello(room, "test").encode())).await.unwrap();
    socket.send(Ws::binary(auth(token).encode())).await.unwrap();
    let mut c = Client { ws, s, socket };
    assert!(matches!(c.recv().await, Message::Welcome { version: 3, .. }));
    let role = match c.recv().await {
        Message::Access { role, .. } => role,
        other => panic!("{other:?}"),
    };
    c.s.set_can_write(role != "viewer");
    let generation = match c.recv().await {
        Message::Mode { generation } => generation,
        other => panic!("{other:?}"),
    };
    assert_eq!(generation, c.s.generation());
    let pull = c.s.pull(&mut c.ws).unwrap();
    c.send(pull).await;
    c.pump().await;
    c
}

async fn set_keys(url: &str, token: &str) -> AccountKeys {
    let k = AccountKeys::generate();
    let body = serde_json::json!({ "public": b64(&k.public().to_bytes()), "backup": b64(b"backup") }).to_string();
    assert_eq!(api(url, "PUT", "/api/keys", token, &body).await.0, 200);
    k
}

#[tokio::test]
async fn convert_then_sync_only_ciphertext() {
    let dir = tempfile::tempdir().unwrap();
    let (url, _stop) = start(dir.path()).await;
    let (ta, ida) = signup(&url, "a@example.com").await;
    let (tb, idb) = signup(&url, "b@example.com").await;

    // 明文的 room：a 建立，b 是 editor，有一篇筆記和一張圖
    let png = b"\x89PNG secret".to_vec();
    let plain_id = sd_core::blob::blob_id(&png);
    assert_eq!(raw(&url, "PUT", &format!("/blob/r1/{plain_id}"), &ta, &png).await.0, 204, "第一個存取的人認領 room");
    let (_, inv) = api(&url, "POST", "/api/rooms/r1/invites", &ta, r#"{"role":"editor"}"#).await;
    let code = inv["code"].as_str().unwrap().to_owned();
    assert_eq!(api(&url, "POST", &format!("/api/invites/{code}/accept"), &tb, "").await.0, 200);

    let mut a_ws = mem();
    type_into(&mut a_ws, "n1", "明文時寫的。");
    let ka = set_keys(&url, &ta).await;
    let kb = set_keys(&url, &tb).await;

    // ── 轉換 ──
    let wk = crypto::generate_key();
    assert_eq!(api(&url, "POST", "/api/rooms/r1/e2ee/begin", &tb, "").await.0, 403, "只有擁有者");
    assert_eq!(api(&url, "POST", "/api/rooms/r1/e2ee/begin", &ta, "").await.0, 200);
    let mut tmp = Session::new("r1", &ida, AccountKeys::from_bytes(&ka.to_bytes()).unwrap(), b"");
    tmp.add_workspace_key(1, wk);
    let state = a_ws.load_doc("n1").unwrap();
    let snap = Message::Snapshot { doc: "n1".into(), upto: 1, sealed: tmp.seal_snapshot("n1", &state).unwrap() };
    assert_eq!(raw(&url, "PUT", "/api/rooms/r1/e2ee/staging/docs/n1", &ta, &snap.encode()).await.0, 200);
    assert_eq!(raw(&url, "PUT", "/api/rooms/r1/e2ee/staging/docs/n2", &ta, &snap.encode()).await.0, 400, "文件 ID 要相符");
    let relay_blob = sd_core::e2ee::blob_relay_id(&wk, &plain_id);
    let sealed_blob = sd_core::e2ee::seal_blob(&wk, 1, &plain_id, &png);
    assert_eq!(raw(&url, "PUT", &format!("/api/rooms/r1/e2ee/staging/blobs/{relay_blob}"), &ta, &sealed_blob).await.0, 200);
    let (_, staged) = api(&url, "GET", "/api/rooms/r1/e2ee/staging", &ta, "").await;
    assert_eq!(staged["docs"], serde_json::json!(["n1"]));
    let wraps = serde_json::json!({ "keys": [
        { "userId": ida, "public": b64(&ka.public().to_bytes()), "wrapped": b64(&crypto::seal(&ka.public(), &wk)) },
        { "userId": idb, "public": b64(&kb.public().to_bytes()), "wrapped": b64(&crypto::seal(&kb.public(), &wk)) },
    ]})
    .to_string();
    let (st, out) = api(&url, "POST", "/api/rooms/r1/e2ee/commit", &ta, &wraps).await;
    assert_eq!(st, 200, "{out}");
    assert!(!dir.path().join("r1.db").exists(), "明文的正本要刪掉");
    assert!(dir.path().join("r1.e2ee.db").exists());
    assert_eq!(api(&url, "POST", "/api/rooms/r1/e2ee/begin", &ta, "").await.0, 400, "不能再轉一次");

    // ── 舊版（v2）客戶端被拒絕 ──
    let (mut old, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
    old.send(Ws::binary(Message::Hello { min: 2, max: 2, room: "r1".into(), client: "old".into() }.encode())).await.unwrap();
    old.send(Ws::binary(auth(&ta).encode())).await.unwrap();
    let Some(Ok(Ws::Binary(b))) = old.next().await else { panic!() };
    assert!(matches!(Message::decode(&b).unwrap(), Message::Error { code, .. } if code == "version"));

    // ── 兩個客戶端只透過密文同步 ──
    let mut a = connect(&url, "r1", &ta, &ida, &ka, mem()).await;
    assert_eq!(a.body("n1"), "明文時寫的。", "從轉換時的快照拿到內容");
    let mut b = connect(&url, "r1", &tb, &idb, &kb, mem()).await;
    a.type_text("n1", "加密後 a 寫的。").await;
    b.pump().await;
    assert_eq!(b.body("n1"), "明文時寫的。加密後 a 寫的。");
    b.type_text("n2", "b 的新筆記").await;
    a.pump().await;
    assert_eq!(a.body("n2"), "b 的新筆記");
    // 明文的訊息不收
    a.send(Message::Update { doc: "n1".into(), update: vec![0, 0] }).await;
    assert!(matches!(a.recv().await, Message::Error { code, .. } if code == "bad-message"));

    // 伺服器的檔案裡沒有明文
    let mut db = std::fs::read(dir.path().join("r1.e2ee.db")).unwrap();
    db.extend(std::fs::read(dir.path().join("r1.e2ee.db-wal")).unwrap_or_default());
    for needle in ["明文時寫的", "加密後", "b 的新筆記", "PNG secret"] {
        let n = needle.as_bytes();
        assert!(!db.windows(n.len()).any(|w| w == n), "伺服器上看得到「{needle}」");
    }

    // 加密過的 blob：ID 由客戶端決定；只有 E2EE 的 room 能用 DELETE
    let (st, got) = raw(&url, "GET", &format!("/blob/r1/{relay_blob}"), &tb, b"").await;
    assert_eq!(st, 200);
    assert_eq!(sd_core::e2ee::open_blob(|g| (g == 1).then_some(wk), &plain_id, &got).unwrap(), png);
    assert_eq!(raw(&url, "DELETE", &format!("/blob/r1/{relay_blob}"), &tb, b"").await.0, 204);
    assert_eq!(raw(&url, "GET", &format!("/blob/r1/{relay_blob}"), &tb, b"").await.0, 404);

    // ── 移除 b、換金鑰：連線中的人被斷開，舊世代的紀錄不再收 ──
    assert_eq!(api(&url, "DELETE", &format!("/api/rooms/r1/members/{idb}"), &ta, "").await.0, 200);
    let (_, info) = api(&url, "GET", "/api/rooms/r1/e2ee", &ta, "").await;
    assert_eq!(info["rotate"], true);
    let wk2 = crypto::generate_key();
    let body = serde_json::json!({ "generation": 2, "keys": [{ "userId": ida, "public": b64(&ka.public().to_bytes()), "wrapped": b64(&crypto::seal(&ka.public(), &wk2)) }] }).to_string();
    let (st, out) = api(&url, "POST", "/api/rooms/r1/e2ee/rotate", &ta, &body).await;
    assert_eq!(st, 200, "{out}");
    loop {
        match a.recv().await {
            Message::Error { code, .. } => {
                assert_eq!(code, "rekey");
                break;
            }
            _ => continue,
        }
    }
    // 舊的 session 還拿著第 1 代：送出被拒絕
    let u = type_into(&mut a.ws, "n1", "x");
    let old_push = a.s.local("n1", &u).unwrap().unwrap();
    let mut a2 = connect(&url, "r1", &ta, &ida, &ka, a.ws).await;
    assert_eq!(a2.s.generation(), 2);
    a2.send(old_push).await;
    assert!(matches!(a2.recv().await, Message::Error { code, .. } if code == "stale-key"));
    a2.type_text("n1", "第二代").await;
    a2.pump().await;
    assert!(a2.body("n1").ends_with("第二代"));
}

#[tokio::test]
async fn v2_client_still_works_on_plaintext_rooms() {
    let dir = tempfile::tempdir().unwrap();
    let (url, _stop) = start(dir.path()).await;
    let (ta, _) = signup(&url, "a@example.com").await;
    let (mut s, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
    s.send(Ws::binary(Message::Hello { min: 2, max: 2, room: "plain".into(), client: "v0.13".into() }.encode())).await.unwrap();
    s.send(Ws::binary(auth(&ta).encode())).await.unwrap();
    let mut frames = vec![];
    while let Ok(Some(Ok(Ws::Binary(b)))) = tokio::time::timeout(Duration::from_millis(300), s.next()).await {
        frames.push(b.to_vec());
    }
    let msgs: Vec<Message> = frames.iter().map(|b| Message::decode(b).unwrap()).collect();
    assert!(matches!(msgs[0], Message::Welcome { version: 2, .. }), "{msgs:?}");
    assert!(matches!(msgs[1], Message::Access { .. }));
    assert_eq!(msgs.len(), 2, "v2 的客戶端不會收到 Mode");
    assert!(frames.iter().all(|b| b[2] == 2), "v2 的客戶端只看得懂版本 byte 是 2 的訊息");
}

#[tokio::test]
async fn guest_sees_only_shared_docs_with_wrapped_keys() {
    let dir = tempfile::tempdir().unwrap();
    let (url, _stop) = start(dir.path()).await;
    let (ta, ida) = signup(&url, "a@example.com").await;
    let (tg, idg) = signup(&url, "g@example.com").await;
    let png = b"\x89PNG".to_vec();
    assert_eq!(raw(&url, "PUT", &format!("/blob/r1/{}", sd_core::blob::blob_id(&png)), &ta, &png).await.0, 204);
    let ka = set_keys(&url, &ta).await;

    // 轉換：兩篇筆記
    let wk = crypto::generate_key();
    assert_eq!(api(&url, "POST", "/api/rooms/r1/e2ee/begin", &ta, "").await.0, 200);
    let mut tmp = Session::new("r1", &ida, AccountKeys::from_bytes(&ka.to_bytes()).unwrap(), b"");
    tmp.add_workspace_key(1, wk);
    for (doc, text) in [("n1", "分享的"), ("n2", "不分享的")] {
        let mut w = mem();
        type_into(&mut w, doc, text);
        let snap = Message::Snapshot { doc: doc.into(), upto: 1, sealed: tmp.seal_snapshot(doc, &w.load_doc(doc).unwrap()).unwrap() };
        assert_eq!(raw(&url, "PUT", &format!("/api/rooms/r1/e2ee/staging/docs/{doc}"), &ta, &snap.encode()).await.0, 200);
    }
    let wraps = serde_json::json!({ "keys": [{ "userId": ida, "public": b64(&ka.public().to_bytes()), "wrapped": b64(&crypto::seal(&ka.public(), &wk)) }] }).to_string();
    assert_eq!(api(&url, "POST", "/api/rooms/r1/e2ee/commit", &ta, &wraps).await.0, 200);

    // 權限索引（只有成員能傳）、分享 n1 給 G
    let index = r#"[{"id":"n1","parent":"","kind":"note"},{"id":"n2","parent":"","kind":"note"}]"#;
    assert_eq!(api(&url, "PUT", "/api/rooms/r1/e2ee/index", &tg, index).await.0, 403);
    assert_eq!(api(&url, "PUT", "/api/rooms/r1/e2ee/index", &ta, index).await.0, 200);
    let (st, out) = api(&url, "POST", "/api/rooms/r1/docs/n1/share", &ta, r#"{"email":"g@example.com","role":"viewer"}"#).await;
    assert_eq!(st, 200, "{out}");

    // G 還沒設定金鑰：訪客清單裡沒有公鑰
    let (_, guests) = api(&url, "GET", "/api/rooms/r1/e2ee/guests", &ta, "").await;
    assert_eq!(guests[0]["userId"], idg.as_str());
    assert!(guests[0]["public"].is_null());
    assert_eq!(guests[0]["grants"], serde_json::json!(["n1"]));
    assert_eq!(api(&url, "GET", "/api/rooms/r1/e2ee/guests", &tg, "").await.0, 403, "訪客看不到訪客清單");
    let kg = set_keys(&url, &tg).await;

    // A 把 n1 的金鑰包給 G
    let bundle = sd_core::e2ee::GuestBundle { keys: [(1, crypto::doc_key(&wk, 1, "n1"))].into(), relay: None };
    let body = serde_json::json!({ "public": b64(&kg.public().to_bytes()), "items": [{ "item": "g1:doc:n1", "wrapped": b64(&crypto::seal(&kg.public(), &serde_json::to_vec(&bundle).unwrap())) }] }).to_string();
    let (st, out) = api(&url, "POST", &format!("/api/rooms/r1/e2ee/guests/{idg}"), &ta, &body).await;
    assert_eq!(st, 200, "{out}");
    assert_eq!(api(&url, "POST", &format!("/api/rooms/r1/e2ee/guests/{ida}"), &ta, &body).await.0, 400, "只能包給訪客");

    // G：只拿到 n1 的金鑰、看不到成員清單；連上後只收到 n1
    let (_, info) = api(&url, "GET", "/api/rooms/r1/e2ee", &tg, "").await;
    assert_eq!(info["mine"], serde_json::json!([]));
    assert_eq!(info["holders"], serde_json::json!([]));
    assert_eq!(info["guest"].as_array().unwrap().len(), 1);
    let mut s = Session::new("r1", &idg, AccountKeys::from_bytes(&kg.to_bytes()).unwrap(), b"");
    s.open_guest_item("g1:doc:n1", &unb64(info["guest"][0]["wrapped"].as_str().unwrap())).unwrap();
    s.set_generation(1);
    s.add_signer(&ida, ka.public());
    let (mut socket, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
    socket.send(Ws::binary(hello("r1", "test").encode())).await.unwrap();
    socket.send(Ws::binary(auth(&tg).encode())).await.unwrap();
    let mut g = Client { ws: mem(), s, socket };
    assert!(matches!(g.recv().await, Message::Welcome { .. }));
    assert_eq!(g.recv().await, Message::Access { role: "".into(), docs: vec![("n1".into(), "viewer".into())] });
    assert_eq!(g.recv().await, Message::Mode { generation: 1 });
    let pull = g.s.pull(&mut g.ws).unwrap();
    g.send(pull).await;
    g.pump().await;
    assert_eq!(g.body("n1"), "分享的");
    assert!(!g.ws.list_docs().unwrap().contains(&"n2".to_string()), "沒分享的不會送來");

    // 收回分享：要換金鑰
    let (_, shares) = api(&url, "GET", "/api/rooms/r1/docs/n1/share", &ta, "").await;
    assert_eq!(shares["users"][0]["userId"], idg.as_str());
    assert_eq!(api(&url, "DELETE", &format!("/api/rooms/r1/docs/n1/share/{idg}"), &ta, "").await.0, 200);
    let (_, info) = api(&url, "GET", "/api/rooms/r1/e2ee", &ta, "").await;
    assert_eq!(info["rotate"], true);
}

#[tokio::test]
async fn backup_and_restore_to_another_relay() {
    // 舊的 Relay：明文的 r1（有筆記和圖片），加密的 r2；另一位成員 b
    let dir1 = tempfile::tempdir().unwrap();
    let (url1, _s1) = start(dir1.path()).await;
    let (ta, ida) = signup(&url1, "a@example.com").await;
    let (tb, _) = signup(&url1, "b@example.com").await;
    let png = b"\x89PNG backup".to_vec();
    let pid = sd_core::blob::blob_id(&png);
    assert_eq!(raw(&url1, "PUT", &format!("/blob/r1/{pid}"), &ta, &png).await.0, 204);
    let (_, inv) = api(&url1, "POST", "/api/rooms/r1/invites", &ta, r#"{"role":"editor"}"#).await;
    assert_eq!(api(&url1, "POST", &format!("/api/invites/{}/accept", inv["code"].as_str().unwrap()), &tb, "").await.0, 200);
    let (mut sock, _) = tokio_tungstenite::connect_async(&url1).await.unwrap();
    sock.send(Ws::binary(hello("r1", "t").encode())).await.unwrap();
    sock.send(Ws::binary(auth(&ta).encode())).await.unwrap();
    let mut w = mem();
    let u = type_into(&mut w, "n1", "要搬家的內容");
    for _ in 0..3 {
        let _ = tokio::time::timeout(Duration::from_secs(2), sock.next()).await;
    }
    sock.send(Ws::binary(Message::Update { doc: "n1".into(), update: u }.encode())).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    drop(sock);
    assert_eq!(api(&url1, "PATCH", "/api/rooms/r1", &ta, r#"{"name":"要搬的工作區"}"#).await.0, 200);

    // 只有擁有者能下載
    assert_eq!(raw(&url1, "GET", "/api/rooms/r1/backup", &tb, b"").await.0, 403);
    let (st, backup) = raw(&url1, "GET", "/api/rooms/r1/backup", &ta, b"").await;
    assert_eq!(st, 200);
    assert!(backup.starts_with(b"SQLite format 3"));

    // 新的 Relay：a 和 b 都有帳號（b 會依 email 對到），c 沒有
    let dir2 = tempfile::tempdir().unwrap();
    let (url2, _s2) = start(dir2.path()).await;
    let (ta2, _) = signup(&url2, "a@example.com").await;
    let (tb2, _) = signup(&url2, "b@example.com").await;
    let (st, rep) = {
        let auth = format!("Bearer {ta2}");
        let (st, out) = http(&url2, "POST", "/api/rooms/import", &[("Authorization", &auth)], &backup).await;
        (st, serde_json::from_slice::<serde_json::Value>(&out).unwrap())
    };
    assert_eq!(st, 200, "{rep}");
    assert_eq!(rep["room"], "r1");
    assert_eq!(rep["name"], "要搬的工作區");
    assert_eq!(rep["members"], 2);
    let (st, _) = raw(&url2, "POST", "/api/rooms/import", &ta2, &backup).await;
    assert_eq!(st, 400, "同一個 ID 不能再匯入一次");
    let (st, _) = raw(&url2, "POST", "/api/rooms/import", &ta2, b"not a backup").await;
    assert_eq!(st, 400);
    let (_, members) = api(&url2, "GET", "/api/rooms/r1/members", &tb2, "").await;
    assert_eq!(members.as_array().unwrap().len(), 2);
    // 圖片和內容都在
    let (st, got) = raw(&url2, "GET", &format!("/blob/r1/{pid}"), &tb2, b"").await;
    assert_eq!((st, got), (200, png.clone()));
    let (mut s2, _) = tokio_tungstenite::connect_async(&url2).await.unwrap();
    s2.send(Ws::binary(hello("r1", "t").encode())).await.unwrap();
    s2.send(Ws::binary(auth(&tb2).encode())).await.unwrap();
    let mut fresh = mem();
    let mut got_text = String::new();
    for _ in 0..3 {
        let _ = tokio::time::timeout(Duration::from_secs(2), s2.next()).await;
    }
    s2.send(Ws::binary(fresh.sync_manifest().unwrap().encode())).await.unwrap();
    while let Ok(Some(Ok(Ws::Binary(b)))) = tokio::time::timeout(Duration::from_millis(500), s2.next()).await {
        let _ = fresh.sync_handle(Message::decode(&b).unwrap());
        if fresh.list_docs().unwrap().contains(&"n1".to_string()) {
            got_text = note_body(fresh.doc("n1").unwrap());
        }
    }
    assert_eq!(got_text, "要搬家的內容");

    // 換一個 ID 匯入，命令列也能備份、還原
    let (st, rep) = {
        let auth = format!("Bearer {ta2}");
        let (st, out) = http(&url2, "POST", "/api/rooms/import?room=r1-copy", &[("Authorization", &auth)], &backup).await;
        (st, serde_json::from_slice::<serde_json::Value>(&out).unwrap())
    };
    assert_eq!((st, rep["room"].as_str()), (200, Some("r1-copy")));
    let file = dir2.path().join("cli.sdbackup");
    let bin = env!("CARGO_BIN_EXE_sd-relay");
    let ok = std::process::Command::new(bin).args(["backup", "r1", "--out"]).arg(&file).arg("--data").arg(dir2.path()).status().unwrap();
    assert!(ok.success());
    let out = std::process::Command::new(bin)
        .args(["restore"])
        .arg(&file)
        .args(["--owner", "b@example.com", "--room", "r1-cli", "--data"])
        .arg(dir2.path())
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    assert!(String::from_utf8_lossy(&out.stdout).contains("r1-cli"));
    let _ = ida;
}

#[tokio::test]
async fn backup_of_encrypted_room_keeps_keys() {
    let dir1 = tempfile::tempdir().unwrap();
    let (url1, _s1) = start(dir1.path()).await;
    let (ta, ida) = signup(&url1, "a@example.com").await;
    let png = b"\x89PNG".to_vec();
    assert_eq!(raw(&url1, "PUT", &format!("/blob/r1/{}", sd_core::blob::blob_id(&png)), &ta, &png).await.0, 204);
    let ka = set_keys(&url1, &ta).await;
    let wk = crypto::generate_key();
    assert_eq!(api(&url1, "POST", "/api/rooms/r1/e2ee/begin", &ta, "").await.0, 200);
    let mut tmp = Session::new("r1", &ida, AccountKeys::from_bytes(&ka.to_bytes()).unwrap(), b"");
    tmp.add_workspace_key(1, wk);
    let mut w = mem();
    type_into(&mut w, "n1", "加密後搬家");
    let snap = Message::Snapshot { doc: "n1".into(), upto: 1, sealed: tmp.seal_snapshot("n1", &w.load_doc("n1").unwrap()).unwrap() };
    assert_eq!(raw(&url1, "PUT", "/api/rooms/r1/e2ee/staging/docs/n1", &ta, &snap.encode()).await.0, 200);
    let wraps = serde_json::json!({ "keys": [{ "userId": ida, "public": b64(&ka.public().to_bytes()), "wrapped": b64(&crypto::seal(&ka.public(), &wk)) }] }).to_string();
    assert_eq!(api(&url1, "POST", "/api/rooms/r1/e2ee/commit", &ta, &wraps).await.0, 200);
    let (st, backup) = raw(&url1, "GET", "/api/rooms/r1/backup", &ta, b"").await;
    assert_eq!(st, 200);
    let n = "加密後搬家".as_bytes();
    assert!(!backup.windows(n.len()).any(|x| x == n), "備份裡也是密文");

    // 新的 Relay：a 還沒有帳號金鑰，帶入原本的公鑰和私鑰備份；包好的工作區金鑰對得上
    let dir2 = tempfile::tempdir().unwrap();
    let (url2, _s2) = start(dir2.path()).await;
    let (ta2, ida2) = signup(&url2, "a@example.com").await;
    let (st, _) = raw(&url2, "POST", "/api/rooms/import?room=other", &ta2, &backup).await;
    assert_eq!(st, 400, "加密的工作區不能換 ID");
    let (st, _) = raw(&url2, "POST", "/api/rooms/import", &ta2, &backup).await;
    assert_eq!(st, 200);
    let (_, mine) = api(&url2, "GET", "/api/keys", &ta2, "").await;
    assert_eq!(mine["keys"][0]["public"], b64(&ka.public().to_bytes()));
    let c = connect(&url2, "r1", &ta2, &ida2, &ka, mem()).await;
    let mut c = c;
    assert_eq!(c.body("n1"), "加密後搬家");
}
