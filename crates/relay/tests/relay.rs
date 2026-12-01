//! Relay 的整合測試：真的開一個 WebSocket 伺服器，客戶端用 sd-core 的 Workspace（記憶體）模擬。
//! 全部都要登入：每個測試先用 HTTP API 註冊帳號。

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use sd_core::schema::{new_doc, note_body, NOTE_BODY};
use sd_core::sync::{auth, hello, Message};
use sd_relay::auth::Registration;
use sd_core::{MemoryStore, Workspace};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message as Ws;
use yrs::updates::decoder::Decode;
use yrs::{ReadTxn, Text, Transact};

type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn start(data: &std::path::Path) -> (String, tokio::sync::oneshot::Sender<()>, std::sync::Arc<sd_relay::Relay>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/sync", listener.local_addr().unwrap());
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let relay = sd_relay::Relay::new(data.to_path_buf(), Registration::Open).unwrap();
    let r = relay.clone();
    tokio::spawn(async move {
        sd_relay::serve(listener, r, async {
            let _ = stopped.await;
        })
        .await
        .unwrap();
    });
    (url, stop, relay)
}

/// 一個測試用的客戶端：本地 Workspace + WebSocket。
struct Client {
    ws: Workspace,
    socket: Socket,
}

impl Client {
    /// 連上並登入，回傳客戶端和 Access 裡的角色。
    async fn connect(url: &str, room: &str, token: &str, ws: Workspace) -> Client {
        Self::connect_as(url, room, token, ws).await.0
    }

    async fn connect_as(url: &str, room: &str, token: &str, ws: Workspace) -> (Client, String) {
        let (c, role, docs) = Self::connect_full(url, room, token, ws).await;
        assert!(docs.is_empty(), "成員沒有單篇權限：{docs:?}");
        (c, role)
    }

    /// 連上並登入，回傳 Access 的角色和單篇權限。
    async fn connect_full(url: &str, room: &str, token: &str, ws: Workspace) -> (Client, String, Vec<(String, String)>) {
        let (mut socket, _) = tokio_tungstenite::connect_async(url).await.unwrap();
        socket.send(Ws::binary(hello(room, "test").encode())).await.unwrap();
        socket.send(Ws::binary(auth(token).encode())).await.unwrap();
        let mut c = Client { ws, socket };
        match c.recv().await {
            Message::Welcome { version, room: r } => {
                assert_eq!(version, sd_core::sync::PROTOCOL_VERSION);
                assert_eq!(r, room);
            }
            other => panic!("預期 Welcome，收到 {other:?}"),
        }
        let (role, docs) = match c.recv().await {
            Message::Access { role, docs } => (role, docs),
            other => panic!("預期 Access，收到 {other:?}"),
        };
        // v3：接著是工作區的模式（這些測試都是明文的工作區）
        assert_eq!(c.recv().await, Message::Mode { generation: 0 });
        let manifest = c.ws.sync_manifest().unwrap();
        c.send(manifest).await;
        (c, role, docs)
    }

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

    /// 處理收到的訊息（回覆要送的），直到一段時間沒有新訊息。
    async fn pump(&mut self) {
        while let Ok(Some(Ok(frame))) = tokio::time::timeout(Duration::from_millis(300), self.socket.next()).await {
            let Ws::Binary(b) = frame else { continue };
            let o = self.ws.sync_handle(Message::decode(&b).unwrap()).unwrap();
            for r in o.replies {
                self.send(r).await;
            }
        }
    }

    /// 模擬 UI 打字：套用到本地正本，並送出 Update。
    async fn type_text(&mut self, doc: &str, text: &str) {
        let d = new_doc();
        let state = self.ws.load_doc(doc).unwrap();
        d.transact_mut().apply_update(yrs::Update::decode_v1(&state).unwrap()).unwrap();
        let sv = d.transact().state_vector();
        let t = d.get_or_insert_text(NOTE_BODY);
        {
            let mut txn = d.transact_mut();
            let len = t.len(&txn);
            t.insert(&mut txn, len, text);
        }
        let u = d.transact().encode_state_as_update_v1(&sv);
        self.ws.apply_update(doc, &u).unwrap();
        self.send(Message::Update { doc: doc.into(), update: u }).await;
    }

    fn body(&mut self, doc: &str) -> String {
        note_body(self.ws.doc(doc).unwrap())
    }
}

fn mem() -> Workspace {
    Workspace::open(Box::new(MemoryStore::new()))
}

#[tokio::test]
async fn two_clients_sync_live_and_data_survives_restart() {
    let dir = tempfile::tempdir().unwrap();
    let (url, stop, relay) = start(dir.path()).await;
    let token = signup(&url, "a@example.com").await;

    // a 先有離線寫好的內容，連上後推給伺服器
    let mut a_ws = mem();
    {
        let d = new_doc();
        d.get_or_insert_text(NOTE_BODY).insert(&mut d.transact_mut(), 0, "a 離線寫的。");
        a_ws.apply_update("n1", &d.transact().encode_state_as_update_v1(&Default::default())).unwrap();
    }
    let mut a = Client::connect(&url, "ws-1", &token, a_ws).await;
    a.pump().await;

    // b 連上後拿到 a 的內容
    let mut b = Client::connect(&url, "ws-1", &token, mem()).await;
    b.pump().await;
    assert_eq!(b.body("n1"), "a 離線寫的。");

    // 即時：a 打字 → b 收到
    a.type_text("n1", "即時修改").await;
    b.pump().await;
    assert_eq!(b.body("n1"), "a 離線寫的。即時修改");
    // b 打字 → a 收到（a 自己送出去的不會被送回來）
    b.type_text("n2", "b 的新筆記").await;
    a.pump().await;
    assert_eq!(a.body("n2"), "b 的新筆記");
    assert_eq!(a.body("n1"), "a 離線寫的。即時修改");

    // 不同 room 互相隔離
    let mut other = Client::connect(&url, "ws-2", &token, mem()).await;
    other.pump().await;
    assert!(other.ws.list_docs().unwrap().is_empty());

    // 帳號和 token 也存在磁碟上，重啟後還能用
    // 所有人離開後 room 從記憶體卸下；重啟伺服器後資料還在
    drop(a);
    drop(b);
    drop(other);
    for _ in 0..50 {
        if relay.loaded_rooms() == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(relay.loaded_rooms(), 0);
    stop.send(()).unwrap();

    let (url, _stop, _relay) = start(dir.path()).await;
    let mut c = Client::connect(&url, "ws-1", &token, mem()).await;
    c.pump().await;
    assert_eq!(c.body("n1"), "a 離線寫的。即時修改");
    assert_eq!(c.body("n2"), "b 的新筆記");
}

#[tokio::test]
async fn rejects_bad_hello_and_messages() {
    let dir = tempfile::tempdir().unwrap();
    let (url, _stop, _relay) = start(dir.path()).await;

    // 協定版本太新
    let (mut s, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
    s.send(Ws::binary(Message::Hello { min: 99, max: 100, room: "r".into(), client: "x".into() }.encode())).await.unwrap();
    let Some(Ok(Ws::Binary(b))) = s.next().await else { panic!() };
    assert!(matches!(Message::decode(&b).unwrap(), Message::Error { code, .. } if code == "version"));

    // 不合法的 room
    let (mut s, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
    s.send(Ws::binary(hello("../../etc", "x").encode())).await.unwrap();
    let Some(Ok(Ws::Binary(b))) = s.next().await else { panic!() };
    assert!(matches!(Message::decode(&b).unwrap(), Message::Error { code, .. } if code == "room"));

    // 第一則不是 Hello
    let (mut s, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
    s.send(Ws::binary(Message::Manifest { docs: vec![] }.encode())).await.unwrap();
    let Some(Ok(Ws::Binary(b))) = s.next().await else { panic!() };
    assert!(matches!(Message::decode(&b).unwrap(), Message::Error { code, .. } if code == "hello"));

    // Hello 之後沒有 Auth、token 不對
    let (mut s, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
    s.send(Ws::binary(hello("r", "x").encode())).await.unwrap();
    s.send(Ws::binary(Message::Manifest { docs: vec![] }.encode())).await.unwrap();
    let Some(Ok(Ws::Binary(b))) = s.next().await else { panic!() };
    assert!(matches!(Message::decode(&b).unwrap(), Message::Error { code, .. } if code == "auth"));
    let (mut s, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
    s.send(Ws::binary(hello("r", "x").encode())).await.unwrap();
    s.send(Ws::binary(auth("sd_not-a-token").encode())).await.unwrap();
    let Some(Ok(Ws::Binary(b))) = s.next().await else { panic!() };
    assert!(matches!(Message::decode(&b).unwrap(), Message::Error { code, .. } if code == "auth"));
    // v1（沒有登入）的客戶端：版本錯誤
    let (mut s, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
    s.send(Ws::binary(Message::Hello { min: 1, max: 1, room: "r".into(), client: "old".into() }.encode())).await.unwrap();
    let Some(Ok(Ws::Binary(b))) = s.next().await else { panic!() };
    assert!(matches!(Message::decode(&b).unwrap(), Message::Error { code, .. } if code == "version"));

    // 連上之後送壞掉的訊息：回 Error，連線不斷
    let token = signup(&url, "a@example.com").await;
    let mut c = Client::connect(&url, "r", &token, mem()).await;
    c.socket.send(Ws::binary(vec![1, 2, 3])).await.unwrap();
    assert!(matches!(c.recv().await, Message::Error { code, .. } if code == "bad-message"));
    c.send(Message::Update { doc: "../x".into(), update: vec![1, 0, 0] }).await;
    // 先收到 Manifest 的回應以外，應該收到 rejected
    loop {
        if let Message::Error { code, .. } = c.recv().await {
            assert_eq!(code, "rejected");
            break;
        }
    }
    c.type_text("ok", "連線還活著").await;
}

/// 很小的 HTTP/1.1 client（測試用，不另外加依賴）：回傳 (狀態碼, headers 小寫, body)。
async fn http(url: &str, method: &str, path: &str, headers: &[(&str, &str)], body: &[u8]) -> (u16, String, Vec<u8>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let host = url.trim_start_matches("ws://").split('/').next().unwrap().to_string();
    let mut s = tokio::net::TcpStream::connect(&host).await.unwrap();
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\nContent-Length: {}\r\n", body.len());
    for (k, v) in headers {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    req.push_str("\r\n");
    s.write_all(req.as_bytes()).await.unwrap();
    // 伺服器可能不讀完太大的 body 就回 413 並關閉連線：寫入、讀取的錯誤都不管，看收到的回應
    let _ = s.write_all(body).await;
    let mut buf = Vec::new();
    let _ = s.read_to_end(&mut buf).await;
    let split = buf.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    let head = String::from_utf8_lossy(&buf[..split]).to_lowercase();
    let status: u16 = head.split_whitespace().nth(1).unwrap().parse().unwrap();
    (status, head, buf[split + 4..].to_vec())
}

/// 帶登入 token 的 HTTP 請求。
async fn http_as(url: &str, token: &str, method: &str, path: &str, headers: &[(&str, &str)], body: &[u8]) -> (u16, String, Vec<u8>) {
    let auth = format!("Bearer {token}");
    let mut h = headers.to_vec();
    h.push(("Authorization", &auth));
    http(url, method, path, &h, body).await
}

/// 用 API 註冊（測試的 relay 是開放註冊），回傳 token。
async fn signup(url: &str, email: &str) -> String {
    let body = format!("{{\"email\":\"{email}\",\"password\":\"password1\",\"name\":\"{email}\"}}");
    let (st, _, out) = http(url, "POST", "/api/register", &[("Content-Type", "application/json")], body.as_bytes()).await;
    assert_eq!(st, 200, "{}", String::from_utf8_lossy(&out));
    let v: serde_json::Value = serde_json::from_slice(&out).unwrap();
    v["token"].as_str().unwrap().to_owned()
}

/// 帶 token 的 JSON API 呼叫，回傳 (狀態碼, JSON)。
async fn api(url: &str, method: &str, path: &str, token: &str, body: &str) -> (u16, serde_json::Value) {
    let auth = format!("Bearer {token}");
    let (st, _, out) = http(url, method, path, &[("Content-Type", "application/json"), ("Authorization", &auth)], body.as_bytes()).await;
    (st, serde_json::from_slice(&out).unwrap_or(serde_json::Value::Null))
}

#[tokio::test]
async fn blobs_over_http() {
    let dir = tempfile::tempdir().unwrap();
    let (url, _stop, relay) = start(dir.path()).await;
    let t = signup(&url, "a@example.com").await;
    let png = b"\x89PNG fake image".to_vec();
    let id = sd_core::blob::blob_id(&png);

    // 上傳、列出、下載
    let (st, _, _) = http_as(&url, &t, "PUT", &format!("/blob/ws-1/{id}"), &[("Content-Type", "image/png")], &png).await;
    assert_eq!(st, 204);
    let (st, _, body) = http_as(&url, &t, "GET", "/blob/ws-1", &[], b"").await;
    assert_eq!(st, 200);
    assert_eq!(String::from_utf8(body).unwrap(), format!("[\"{id}\"]"));
    let (st, head, body) = http_as(&url, &t, "GET", &format!("/blob/ws-1/{id}"), &[], b"").await;
    assert_eq!(st, 200);
    assert!(head.contains("content-type: image/png"), "{head}");
    assert!(head.contains("access-control-allow-origin: *"), "Web 版需要 CORS：{head}");
    assert_eq!(body, png);

    // 不同 room 互相隔離
    assert_eq!(http_as(&url, &t, "GET", &format!("/blob/ws-2/{id}"), &[], b"").await.0, 404);
    // 內容跟 ID 不符、ID 或 room 不合法
    let other = sd_core::blob::blob_id(b"other");
    assert_eq!(http_as(&url, &t, "PUT", &format!("/blob/ws-1/{other}"), &[], &png).await.0, 400);
    assert_eq!(http_as(&url, &t, "PUT", "/blob/ws-1/abc", &[], &png).await.0, 400);
    assert_eq!(http_as(&url, &t, "GET", &format!("/blob/..%2Fetc/{id}"), &[], b"").await.0, 400);
    // CORS 的 preflight
    let (st, head, _) = http_as(&url, &t, "OPTIONS", &format!("/blob/ws-1/{id}"), &[("Origin", "http://app"), ("Access-Control-Request-Method", "PUT")], b"").await;
    assert_eq!(st, 204);
    assert!(head.contains("access-control-allow-headers: content-type, authorization"), "{head}");

    // 沒有 WebSocket 連線時，HTTP 用完 room 就卸下
    assert_eq!(relay.loaded_rooms(), 0);

    // 用 WebSocket 連上的客戶端也看得到 HTTP 上傳的 blob（同一份正本）
    let mut c = Client::connect(&url, "ws-1", &t, mem()).await;
    c.pump().await;
    assert_eq!(relay.loaded_rooms(), 1);
    assert_eq!(http_as(&url, &t, "GET", "/blob/ws-1", &[], b"").await.0, 200);
    assert_eq!(relay.loaded_rooms(), 1, "有連線時 HTTP 不會卸下 room");
}

#[tokio::test]
async fn chunked_upload_resumes_and_verifies() {
    let dir = tempfile::tempdir().unwrap();
    let (url, _stop, _relay) = start(dir.path()).await;
    let t = signup(&url, "a@example.com").await;
    let data: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
    let id = sd_core::blob::blob_id(&data);
    let size = data.len();
    let up = format!("/blob/ws-1/{id}/upload");
    let chunk = |o: usize, n: usize| (format!("{up}?offset={o}&size={size}"), data[o..(o + n).min(size)].to_vec());

    // 還沒傳過
    let (st, _, body) = http_as(&url, &t, "GET", &up, &[], b"").await;
    assert_eq!((st, String::from_utf8(body).unwrap()), (200, "{\"offset\":0,\"done\":false}".to_string()));

    // 第一段
    let (p, b) = chunk(0, 100_000);
    let (st, _, body) = http_as(&url, &t, "PUT", &p, &[("Content-Type", "application/pdf")], &b).await;
    assert_eq!((st, String::from_utf8(body).unwrap()), (200, "{\"offset\":100000,\"done\":false}".to_string()));
    // 斷線後重來：問一下傳到哪裡
    let (_, _, body) = http_as(&url, &t, "GET", &up, &[], b"").await;
    assert_eq!(String::from_utf8(body).unwrap(), "{\"offset\":100000,\"done\":false}");
    // offset 對不上：409，告訴客戶端該從哪裡接
    let (p, b) = chunk(0, 100_000);
    let (st, _, body) = http_as(&url, &t, "PUT", &p, &[], &b).await;
    assert_eq!((st, String::from_utf8(body).unwrap()), (409, "{\"offset\":100000,\"done\":false}".to_string()));
    // 還沒傳完，下載不到
    assert_eq!(http_as(&url, &t, "GET", &format!("/blob/ws-1/{id}"), &[], b"").await.0, 404);
    // 接著傳完
    let (p, b) = chunk(100_000, 100_000);
    assert_eq!(http_as(&url, &t, "PUT", &p, &[("Content-Type", "application/pdf")], &b).await.0, 200);
    let (p, b) = chunk(200_000, 100_000);
    let (st, _, body) = http_as(&url, &t, "PUT", &p, &[("Content-Type", "application/pdf")], &b).await;
    assert_eq!((st, String::from_utf8(body).unwrap()), (200, format!("{{\"offset\":{size},\"done\":true}}")));
    let (st, head, body) = http_as(&url, &t, "GET", &format!("/blob/ws-1/{id}"), &[], b"").await;
    assert_eq!(st, 200);
    assert!(head.contains("content-type: application/pdf"), "{head}");
    assert_eq!(body, data);
    // 已經有了：直接 done
    let (_, _, body) = http_as(&url, &t, "GET", &up, &[], b"").await;
    assert_eq!(String::from_utf8(body).unwrap(), "{\"offset\":0,\"done\":true}");
    assert!(std::fs::read_dir(dir.path().join("uploads")).unwrap().next().is_none(), "暫存檔已經刪掉");

    // 內容跟 ID 不符：收完才知道，整個丟掉
    let fake = sd_core::blob::blob_id(b"something else");
    let (st, _, _) = http_as(&url, &t, "PUT", &format!("/blob/ws-1/{fake}/upload?offset=0&size=5"), &[], b"hello").await;
    assert_eq!(st, 400);
    let (_, _, body) = http_as(&url, &t, "GET", &format!("/blob/ws-1/{fake}/upload"), &[], b"").await;
    assert_eq!(String::from_utf8(body).unwrap(), "{\"offset\":0,\"done\":false}");

    // 參數不對、太大、超過 size
    assert_eq!(http_as(&url, &t, "PUT", &up, &[], b"x").await.0, 400);
    let too_big = sd_relay::MAX_BLOB + 1;
    assert_eq!(http_as(&url, &t, "PUT", &format!("/blob/ws-1/{fake}/upload?offset=0&size={too_big}"), &[], b"x").await.0, 413);
    assert_eq!(http_as(&url, &t, "PUT", &format!("/blob/ws-1/{fake}/upload?offset=0&size=2"), &[], b"xyz").await.0, 400);
    let big_chunk = vec![0u8; sd_relay::MAX_CHUNK + 1];
    assert_eq!(http_as(&url, &t, "PUT", &format!("/blob/ws-1/{fake}/upload?offset=0&size={}", big_chunk.len()), &[], &big_chunk).await.0, 413);
}

#[tokio::test]
async fn unused_blobs_are_collected_after_grace_period() {
    use sd_core::schema::{insert_node, NodeInfo, NodeKind, NODES, WORKSPACE_DOC};
    const DAY: i64 = 24 * 60 * 60 * 1000;
    let dir = tempfile::tempdir().unwrap();
    let (url, _stop, relay) = start(dir.path()).await;
    let t = signup(&url, "a@example.com").await;
    let used = b"used image".to_vec();
    let unused = b"deleted image".to_vec();
    let (used_id, unused_id) = (sd_core::blob::blob_id(&used), sd_core::blob::blob_id(&unused));
    for b in [&used, &unused] {
        let id = sd_core::blob::blob_id(b);
        assert_eq!(http_as(&url, &t, "PUT", &format!("/blob/ws-1/{id}"), &[("Content-Type", "image/png")], b).await.0, 204);
    }
    // 還沒有檔案樹（資料還沒同步上來）：什麼都不刪
    let r = relay.gc_all(100 * DAY, 0);
    assert_eq!(r.len(), 1);
    assert!(r[0].1.as_ref().unwrap().deleted.is_empty());

    // 一篇筆記引用其中一張
    let mut ws = mem();
    let d = new_doc();
    let m = d.get_or_insert_map(NODES);
    {
        let mut txn = d.transact_mut();
        insert_node(&mut txn, &m, &NodeInfo { id: "n1".into(), kind: NodeKind::Note, title: "n1".into(), parent: String::new(), order: "a".into(), trashed: false });
    }
    ws.apply_update(WORKSPACE_DOC, &d.transact().encode_state_as_update_v1(&Default::default())).unwrap();
    let mut c = Client::connect(&url, "ws-1", &t, ws).await;
    c.pump().await;
    c.type_text("n1", &format!("![](blob:{used_id})")).await;
    c.pump().await;

    // 第一次只記下來；寬限期過了才刪（有連線的 room 也照樣清）
    let r = relay.gc_all(0, 30 * DAY);
    let rep = r[0].1.as_ref().unwrap();
    assert_eq!((rep.used, rep.pending, rep.deleted.len()), (1, 1, 0));
    assert_eq!(http_as(&url, &t, "GET", &format!("/blob/ws-1/{unused_id}"), &[], b"").await.0, 200);
    let r = relay.gc_all(30 * DAY, 30 * DAY);
    assert_eq!(r[0].1.as_ref().unwrap().deleted, vec![unused_id.clone()]);
    assert_eq!(http_as(&url, &t, "GET", &format!("/blob/ws-1/{unused_id}"), &[], b"").await.0, 404);
    assert_eq!(http_as(&url, &t, "GET", &format!("/blob/ws-1/{used_id}"), &[], b"").await.0, 200);
    let (_, _, body) = http_as(&url, &t, "GET", "/blob/ws-1", &[], b"").await;
    assert_eq!(String::from_utf8(body).unwrap(), format!("[\"{used_id}\"]"));
}

/// 等到收到某種錯誤（中間的同步訊息略過）。
async fn expect_error(c: &mut Client, want: &str) {
    loop {
        match c.recv().await {
            Message::Error { code, .. } if code == want => return,
            Message::Error { code, message } => panic!("預期錯誤 {want}，收到 {code}：{message}"),
            _ => continue,
        }
    }
}

#[tokio::test]
async fn accounts_rooms_and_invites_over_api() {
    let dir = tempfile::tempdir().unwrap();
    let (url, _stop, _relay) = start(dir.path()).await;

    let (st, info) = api(&url, "GET", "/api", "", "").await;
    assert_eq!((st, info["registration"].as_str(), info["hasUsers"].as_bool()), (200, Some("open"), Some(false)));

    // 註冊：第一個人是管理員；登入、me
    let owner = signup(&url, "owner@example.com").await;
    let (_, me) = api(&url, "GET", "/api/me", &owner, "").await;
    assert_eq!((me["email"].as_str(), me["isAdmin"].as_bool()), (Some("owner@example.com"), Some(true)));
    let (st, err) = api(&url, "POST", "/api/login", "", r#"{"email":"owner@example.com","password":"wrong-pass"}"#).await;
    assert_eq!((st, err["error"].as_str()), (401, Some("bad-credentials")));
    let (st, login) = api(&url, "POST", "/api/login", "", r#"{"email":"OWNER@example.com","password":"password1"}"#).await;
    assert_eq!(st, 200);
    assert!(login["token"].as_str().unwrap().starts_with("sd_"));
    assert_eq!(api(&url, "GET", "/api/me", "", "").await.0, 401);

    // 連上 room = 建立工作區（成為 owner）；改名
    let (_, role) = Client::connect_as(&url, "room-1", &owner, mem()).await;
    assert_eq!(role, "owner");
    assert_eq!(api(&url, "PATCH", "/api/rooms/room-1", &owner, r#"{"name":"專案"}"#).await.0, 200);
    let (_, rooms) = api(&url, "GET", "/api/rooms", &owner, "").await;
    assert_eq!(rooms, serde_json::json!([{ "id": "room-1", "name": "專案", "role": "owner" }]));

    // 工作區邀請 → 新的人用它註冊並加入
    let (_, inv) = api(&url, "POST", "/api/rooms/room-1/invites", &owner, r#"{"role":"viewer"}"#).await;
    let code = inv["code"].as_str().unwrap().to_owned();
    let (_, info) = api(&url, "GET", &format!("/api/invites/{code}"), "", "").await;
    assert_eq!((info["roomName"].as_str(), info["role"].as_str()), (Some("專案"), Some("viewer")));
    let body = format!(r#"{{"email":"v@example.com","password":"password1","name":"小明","invite":"{code}"}}"#);
    let (_, reg) = api(&url, "POST", "/api/register", "", &body).await;
    let viewer = reg["token"].as_str().unwrap().to_owned();
    let (_, members) = api(&url, "GET", "/api/rooms/room-1/members", &viewer, "").await;
    assert_eq!(members.as_array().unwrap().len(), 2);
    let viewer_id = members.as_array().unwrap().iter().find(|m| m["name"] == "小明").unwrap()["userId"].as_str().unwrap().to_owned();

    // 權限：viewer 不能改別人的角色、不能發邀請；不是成員的人看不到
    assert_eq!(api(&url, "PATCH", &format!("/api/rooms/room-1/members/{viewer_id}"), &viewer, r#"{"role":"owner"}"#).await.0, 403);
    assert_eq!(api(&url, "POST", "/api/rooms/room-1/invites", &viewer, "{}").await.0, 403);
    let stranger = signup(&url, "s@example.com").await;
    assert_eq!(api(&url, "GET", "/api/rooms/room-1/members", &stranger, "").await.0, 403);
    let (mut s, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
    s.send(Ws::binary(hello("room-1", "x").encode())).await.unwrap();
    s.send(Ws::binary(auth(&stranger).encode())).await.unwrap();
    let Some(Ok(Ws::Binary(b))) = s.next().await else { panic!() };
    assert!(matches!(Message::decode(&b).unwrap(), Message::Error { code, .. } if code == "forbidden"));

    // 個人存取 token：建立、列出、用它連線、撤銷
    let (_, pat) = api(&url, "POST", "/api/tokens", &owner, r#"{"label":"MCP"}"#).await;
    let pat_token = pat["token"].as_str().unwrap().to_owned();
    let (_, list) = api(&url, "GET", "/api/tokens", &owner, "").await;
    assert_eq!(list[0]["label"], "MCP");
    let (_, role) = Client::connect_as(&url, "room-1", &pat_token, mem()).await;
    assert_eq!(role, "owner");
    assert_eq!(api(&url, "DELETE", &format!("/api/tokens/{}", pat["info"]["id"].as_str().unwrap()), &owner, "").await.0, 200);
    assert_eq!(api(&url, "GET", "/api/me", &pat_token, "").await.0, 401);
}

#[tokio::test]
async fn viewers_are_read_only_and_permission_changes_apply_live() {
    let dir = tempfile::tempdir().unwrap();
    let (url, _stop, _relay) = start(dir.path()).await;
    let owner = signup(&url, "owner@example.com").await;
    let mut o = Client::connect(&url, "room-1", &owner, mem()).await;
    o.pump().await;
    o.type_text("n1", "原本的內容").await;
    let (_, inv) = api(&url, "POST", "/api/rooms/room-1/invites", &owner, r#"{"role":"viewer"}"#).await;
    let other = signup(&url, "v@example.com").await;
    let code = inv["code"].as_str().unwrap();
    api(&url, "POST", &format!("/api/invites/{code}/accept"), &other, "").await;

    // viewer：讀得到，寫不進去
    let (mut v, role) = Client::connect_as(&url, "room-1", &other, mem()).await;
    assert_eq!(role, "viewer");
    v.pump().await;
    assert_eq!(v.body("n1"), "原本的內容");
    v.type_text("n1", "偷改").await;
    expect_error(&mut v, "read-only").await;
    o.pump().await;
    assert_eq!(o.body("n1"), "原本的內容", "owner 沒有收到 viewer 的修改");

    // owner 把他改成 editor：連線中立刻收到新的 Access，之後能寫
    let (_, members) = api(&url, "GET", "/api/rooms/room-1/members", &owner, "").await;
    let vid = members.as_array().unwrap().iter().find(|m| m["email"] == "v@example.com").unwrap()["userId"].as_str().unwrap().to_owned();
    assert_eq!(api(&url, "PATCH", &format!("/api/rooms/room-1/members/{vid}"), &owner, r#"{"role":"editor"}"#).await.0, 200);
    loop {
        if let Message::Access { role, .. } = v.recv().await {
            assert_eq!(role, "editor");
            break;
        }
    }
    v.type_text("n2", "editor 寫的").await;
    o.pump().await;
    assert_eq!(o.body("n2"), "editor 寫的");

    // 移除成員：連線被斷
    assert_eq!(api(&url, "DELETE", &format!("/api/rooms/room-1/members/{vid}"), &owner, "").await.0, 200);
    expect_error(&mut v, "forbidden").await;

    // 登出：那個 token 的連線也被斷
    api(&url, "POST", "/api/logout", &owner, "").await;
    expect_error(&mut o, "auth").await;
}

#[tokio::test]
async fn blobs_need_permission() {
    let dir = tempfile::tempdir().unwrap();
    let (url, _stop, _relay) = start(dir.path()).await;
    let owner = signup(&url, "owner@example.com").await;
    let png = b"\x89PNG secret".to_vec();
    let id = sd_core::blob::blob_id(&png);
    assert_eq!(http_as(&url, &owner, "PUT", &format!("/blob/room-1/{id}"), &[], &png).await.0, 204);

    assert_eq!(http(&url, "GET", &format!("/blob/room-1/{id}"), &[], b"").await.0, 401, "沒登入");
    let stranger = signup(&url, "s@example.com").await;
    assert_eq!(http_as(&url, &stranger, "GET", &format!("/blob/room-1/{id}"), &[], b"").await.0, 403, "不是成員");

    let (_, inv) = api(&url, "POST", "/api/rooms/room-1/invites", &owner, r#"{"role":"viewer"}"#).await;
    api(&url, "POST", &format!("/api/invites/{}/accept", inv["code"].as_str().unwrap()), &stranger, "").await;
    assert_eq!(http_as(&url, &stranger, "GET", &format!("/blob/room-1/{id}"), &[], b"").await.0, 200, "viewer 讀得到");
    let other = b"viewer upload".to_vec();
    let oid = sd_core::blob::blob_id(&other);
    assert_eq!(http_as(&url, &stranger, "PUT", &format!("/blob/room-1/{oid}"), &[], &other).await.0, 403, "viewer 不能上傳");
}

#[tokio::test]
async fn invite_page_explains_how_to_join() {
    let dir = tempfile::tempdir().unwrap();
    let (url, _stop, _relay) = start(dir.path()).await;
    let owner = signup(&url, "owner@example.com").await;
    let _ = Client::connect(&url, "room-1", &owner, mem()).await;
    api(&url, "PATCH", "/api/rooms/room-1", &owner, r#"{"name":"<b>專案</b>"}"#).await;
    let (_, inv) = api(&url, "POST", "/api/rooms/room-1/invites", &owner, r#"{"role":"editor"}"#).await;
    let (st, head, body) = http(&url, "GET", &format!("/invite/{}", inv["code"].as_str().unwrap()), &[], b"").await;
    let body = String::from_utf8(body).unwrap();
    assert_eq!(st, 200);
    assert!(head.contains("text/html"));
    assert!(body.contains("&lt;b&gt;專案&lt;/b&gt;"), "名稱要跳脫：{body}");
    assert!(body.contains("加入 Relay 上的工作區"));
    let (_, _, bad) = http(&url, "GET", "/invite/nope", &[], b"").await;
    assert!(String::from_utf8(bad).unwrap().contains("無效"));
}

// ── 單篇權限 ──

/// owner 在本地建一棵檔案樹送上去：folder/{note-a, db（列 r1）}、note-b。
async fn seed_tree(c: &mut Client) {
    use sd_core::schema::{insert_node, NodeInfo, NodeKind, NODES, WORKSPACE_DOC};
    let d = new_doc();
    let m = d.get_or_insert_map(NODES);
    {
        let mut txn = d.transact_mut();
        for (i, (id, kind, parent)) in [("folder", NodeKind::Folder, ""), ("note-a", NodeKind::Note, "folder"), ("db", NodeKind::Database, "folder"), ("note-b", NodeKind::Note, "")].into_iter().enumerate() {
            insert_node(&mut txn, &m, &NodeInfo { id: id.into(), kind, title: format!("{id} 的標題"), parent: parent.into(), order: format!("a{i}"), trashed: false });
        }
    }
    let u = d.transact().encode_state_as_update_v1(&Default::default());
    c.ws.apply_update(WORKSPACE_DOC, &u).unwrap();
    c.send(Message::Update { doc: WORKSPACE_DOC.into(), update: u }).await;
    add_row(c, "db", "r1").await;
    c.type_text("note-a", "A 的內容").await;
    c.type_text("note-b", "不分享的內容").await;
    c.type_text("r1", "第一列的正文").await;
}

/// 在資料庫新增一列（寫進資料庫 Doc 的 rows）。
async fn add_row(c: &mut Client, db: &str, row: &str) {
    use yrs::Map;
    let d = new_doc();
    let state = c.ws.load_doc(db).unwrap();
    d.transact_mut().apply_update(yrs::Update::decode_v1(&state).unwrap()).unwrap();
    let sv = d.transact().state_vector();
    let rows = d.get_or_insert_map("rows");
    rows.insert(&mut d.transact_mut(), row, yrs::MapPrelim::default());
    let u = d.transact().encode_state_as_update_v1(&sv);
    c.ws.apply_update(db, &u).unwrap();
    c.send(Message::Update { doc: db.into(), update: u }).await;
}

#[tokio::test]
async fn guests_only_get_shared_pages_and_follow_changes() {
    let dir = tempfile::tempdir().unwrap();
    let (url, _stop, _relay) = start(dir.path()).await;
    let owner = signup(&url, "owner@example.com").await;
    let mut o = Client::connect(&url, "room-1", &owner, mem()).await;
    o.pump().await;
    seed_tree(&mut o).await;
    o.pump().await;

    // 分享資料夾給已經註冊的人（viewer）
    let guest = signup(&url, "g@example.com").await;
    let (st, err) = api(&url, "POST", "/api/rooms/room-1/docs/folder/share", &owner, r#"{"email":"nobody@example.com","role":"viewer"}"#).await;
    assert_eq!((st, err["error"].as_str()), (404, Some("not-found")), "沒註冊的人要用分享連結");
    assert_eq!(api(&url, "POST", "/api/rooms/room-1/docs/folder/share", &guest, r#"{"email":"g@example.com","role":"editor"}"#).await.0, 403, "只有 owner 能分享");
    assert_eq!(api(&url, "POST", "/api/rooms/room-1/docs/folder/share", &owner, r#"{"email":"g@example.com","role":"viewer"}"#).await.0, 200);
    let (_, shares) = api(&url, "GET", "/api/rooms/room-1/docs/folder/share", &owner, "").await;
    assert_eq!(shares["users"][0]["email"], "g@example.com");

    // 訪客：只收到資料夾底下的文件，沒有檔案樹，也沒有不分享的那篇
    let (mut g, role, docs) = Client::connect_full(&url, "room-1", &guest, mem()).await;
    assert_eq!(role, "", "訪客沒有工作區角色");
    let ids: Vec<&str> = docs.iter().map(|(d, _)| d.as_str()).collect();
    assert_eq!(ids, ["db", "folder", "note-a", "r1"]);
    g.pump().await;
    let mut have = g.ws.list_docs().unwrap();
    have.sort();
    assert_eq!(have, ["db", "note-a", "r1"], "空的資料夾 Doc 沒有內容，不會送");
    assert_eq!(g.body("note-a"), "A 的內容");
    let (_, nodes) = api(&url, "GET", "/api/rooms/room-1/shared", &guest, "").await;
    let titles: Vec<&str> = nodes.as_array().unwrap().iter().map(|n| n["title"].as_str().unwrap()).collect();
    assert_eq!(titles, ["folder 的標題", "note-a 的標題", "db 的標題"]);
    let (_, rooms) = api(&url, "GET", "/api/shared", &guest, "").await;
    assert_eq!(rooms[0]["id"], "room-1");

    // viewer 不能寫；看不到的文件更不能寫
    g.type_text("note-a", "偷改").await;
    expect_error(&mut g, "read-only").await;
    g.type_text("note-b", "偷寫").await;
    expect_error(&mut g, "forbidden-doc").await;

    // owner 在分享的資料庫加一列、改了不分享的那篇：訪客收到新的列，收不到另一篇
    add_row(&mut o, "db", "r2").await;
    o.type_text("r2", "第二列").await;
    o.type_text("note-b", "更多秘密").await;
    g.pump().await;
    assert_eq!(g.body("r2"), "第二列");
    assert_eq!(g.body("note-b"), "偷寫", "只有自己被拒絕的那段，收不到 owner 的內容");

    // 提高成 editor：連線中收到新的 Access，可以寫了
    api(&url, "POST", "/api/rooms/room-1/docs/folder/share", &owner, r#"{"email":"g@example.com","role":"editor"}"#).await;
    loop {
        if let Message::Access { docs, .. } = g.recv().await {
            assert!(docs.iter().all(|(_, r)| r == "editor"));
            break;
        }
    }
    // Relay 請訪客補送之前被拒絕的修改（真正的 SyncClient 會自動回覆），之後的修改才接得上
    g.pump().await;
    g.type_text("note-a", "，訪客補充").await;
    o.pump().await;
    assert_eq!(o.body("note-a"), "A 的內容偷改，訪客補充", "兩邊收斂成訪客畫面上的內容");
    assert_eq!(g.body("note-a"), o.body("note-a"));

    // 收回：訪客被斷線
    let (_, shares) = api(&url, "GET", "/api/rooms/room-1/docs/folder/share", &owner, "").await;
    let gid = shares["users"][0]["userId"].as_str().unwrap().to_owned();
    assert_eq!(api(&url, "DELETE", &format!("/api/rooms/room-1/docs/folder/share/{gid}"), &owner, "").await.0, 200);
    expect_error(&mut g, "forbidden").await;
}

#[tokio::test]
async fn share_links_register_guests_and_grants_raise_member_roles() {
    let dir = tempfile::tempdir().unwrap();
    let (url, _stop, _relay) = start(dir.path()).await;
    let owner = signup(&url, "owner@example.com").await;
    let mut o = Client::connect(&url, "room-1", &owner, mem()).await;
    o.pump().await;
    seed_tree(&mut o).await;
    o.pump().await;

    // 分享連結：沒帳號的人用它註冊，直接成為那一頁的訪客
    assert_eq!(api(&url, "POST", "/api/rooms/room-1/docs/missing/link", &owner, r#"{"role":"viewer"}"#).await.0, 404);
    let (_, link) = api(&url, "POST", "/api/rooms/room-1/docs/note-a/link", &owner, r#"{"role":"viewer"}"#).await;
    let code = link["code"].as_str().unwrap().to_owned();
    let (_, info) = api(&url, "GET", &format!("/api/invites/{code}"), "", "").await;
    assert_eq!((info["kind"].as_str(), info["docTitle"].as_str(), info["role"].as_str()), (Some("doc"), Some("note-a 的標題"), Some("viewer")));
    let body = format!(r#"{{"email":"new@example.com","password":"password1","name":"新人","invite":"{code}"}}"#);
    let (_, reg) = api(&url, "POST", "/api/register", "", &body).await;
    let newbie = reg["token"].as_str().unwrap().to_owned();
    let (_, _, docs) = Client::connect_full(&url, "room-1", &newbie, mem()).await;
    assert_eq!(docs, [("note-a".to_string(), "viewer".to_string())]);
    let (_, shares) = api(&url, "GET", "/api/rooms/room-1/docs/note-a/share", &owner, "").await;
    assert_eq!(shares["link"], "viewer");
    // 關掉連結：之後的人不能用
    api(&url, "DELETE", "/api/rooms/room-1/docs/note-a/link", &owner, "").await;
    let (st, _) = api(&url, "GET", &format!("/api/invites/{code}"), "", "").await;
    assert_eq!(st, 404);

    // 工作區的 viewer 在某一頁被提高成 editor：只有那一頁能寫
    let (_, inv) = api(&url, "POST", "/api/rooms/room-1/invites", &owner, r#"{"role":"viewer"}"#).await;
    let member = signup(&url, "m@example.com").await;
    api(&url, "POST", &format!("/api/invites/{}/accept", inv["code"].as_str().unwrap()), &member, "").await;
    api(&url, "POST", "/api/rooms/room-1/docs/db/share", &owner, r#"{"email":"m@example.com","role":"editor"}"#).await;
    let (mut m, role, docs) = Client::connect_full(&url, "room-1", &member, mem()).await;
    assert_eq!(role, "viewer");
    assert_eq!(docs.iter().map(|(d, _)| d.as_str()).collect::<Vec<_>>(), ["db", "r1"], "資料庫和它的列");
    m.pump().await;
    assert_eq!(m.body("note-b"), "不分享的內容", "成員看得到全部");
    m.type_text("r1", "，成員補充").await;
    m.type_text("note-b", "不行").await;
    expect_error(&mut m, "read-only").await;
    o.pump().await;
    assert_eq!(o.body("r1"), "第一列的正文，成員補充");
    assert_eq!(o.body("note-b"), "不分享的內容");
}


#[tokio::test]
async fn magic_link_login() {
    let dir = tempfile::tempdir().unwrap();
    let (url, _stop, relay) = start(dir.path()).await;
    let mail = dir.path().join("mail");
    // 沒設定寄信：不提供
    let (st, _) = api(&url, "POST", "/api/login/magic", "", r#"{"email":"a@example.com"}"#).await;
    assert_eq!(st, 400);
    relay.set_mailer(Some(sd_relay::magic::Mailer::Dir { dir: mail.clone(), from: "share-doc <noreply@test>".into() }));
    let (_, _, info) = http(&url, "GET", "/api", &[], b"").await;
    assert!(String::from_utf8_lossy(&info).contains("\"magicLink\":true"));

    let token = signup(&url, "a@example.com").await;
    let _ = token;
    // 沒有帳號的 email：一樣回 id 和 poll，但不寄信，之後一直是等待中
    let (st, ghost) = api(&url, "POST", "/api/login/magic", "", r#"{"email":"nobody@example.com"}"#).await;
    assert_eq!(st, 200);
    let (_, p) = api(&url, "POST", "/api/login/magic/poll", "", &serde_json::json!({ "id": ghost["id"], "poll": ghost["poll"] }).to_string()).await;
    assert_eq!(p["pending"], true);

    let (st, req) = api(&url, "POST", "/api/login/magic", "", r#"{"email":"A@Example.com "}"#).await;
    assert_eq!(st, 200);
    let files: Vec<_> = std::fs::read_dir(&mail).unwrap().filter_map(|e| e.ok()).collect();
    assert_eq!(files.len(), 1, "只有有帳號的 email 會收到信");
    let eml = std::fs::read_to_string(files[0].path()).unwrap();
    assert!(eml.contains("To: a@example.com"));
    let link = eml.lines().find(|l| l.contains("/login/")).unwrap().trim().to_owned();
    let path = &link[link.find("/login/").unwrap()..];

    // 還沒按：等待中；猜錯 poll 拿不到
    let poll = serde_json::json!({ "id": req["id"], "poll": req["poll"] }).to_string();
    let (_, p) = api(&url, "POST", "/api/login/magic/poll", "", &poll).await;
    assert_eq!(p["pending"], true);
    let (st, _) = api(&url, "POST", "/api/login/magic/poll", "", &serde_json::json!({ "id": req["id"], "poll": "wrong" }).to_string()).await;
    assert_eq!(st, 400);
    // 打開連結（GET）只顯示按鈕，不會登入
    let (st, _, page) = http(&url, "GET", path, &[], b"").await;
    assert_eq!(st, 200);
    assert!(String::from_utf8_lossy(&page).contains("magic-approve"));
    let (_, p) = api(&url, "POST", "/api/login/magic/poll", "", &poll).await;
    assert_eq!(p["pending"], true);
    // 按下：App 拿到 session token（只拿得到一次）
    let (st, _, done) = http(&url, "POST", path, &[], b"").await;
    assert_eq!(st, 200);
    assert!(String::from_utf8_lossy(&done).contains("magic-done"));
    let (_, p) = api(&url, "POST", "/api/login/magic/poll", "", &poll).await;
    let session = p["token"].as_str().unwrap().to_owned();
    assert_eq!(p["user"]["email"], "a@example.com");
    let (st, me) = api(&url, "GET", "/api/me", &session, "").await;
    assert_eq!((st, me["email"].as_str()), (200, Some("a@example.com")));
    let (st, _) = api(&url, "POST", "/api/login/magic/poll", "", &poll).await;
    assert_eq!(st, 400, "只能拿一次");
    // 連結用過了
    let (_, _, again) = http(&url, "POST", path, &[], b"").await;
    assert!(String::from_utf8_lossy(&again).contains("無效"));

    // 一小時最多 5 次（用過的也算）
    for _ in 0..4 {
        assert_eq!(api(&url, "POST", "/api/login/magic", "", r#"{"email":"a@example.com"}"#).await.0, 200);
    }
    assert_eq!(api(&url, "POST", "/api/login/magic", "", r#"{"email":"a@example.com"}"#).await.0, 429);
}
