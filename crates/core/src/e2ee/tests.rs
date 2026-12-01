use super::*;
use crate::schema::{new_doc, note_body, NOTE_BODY};
use crate::MemoryStore;
use yrs::{ReadTxn, Text, Transact};

const ROOM: &str = "room-1";

fn ws() -> Workspace {
    Workspace::open(Box::new(MemoryStore::new()))
}

/// 模擬 UI 在某份文件打字，回傳 update（已套用到 w）。
fn type_into(w: &mut Workspace, id: &str, text: &str) -> Vec<u8> {
    let d = new_doc();
    let state = w.load_doc(id).unwrap();
    d.transact_mut().apply_update(Update::decode_v1(&state).unwrap()).unwrap();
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

/// 測試用的 Relay：一個 SealedRoom + 目前的世代。
struct Relay {
    room: SealedRoom,
    generation: u32,
}

/// 一個客戶端：本地正本 + Session。
struct Client {
    user: String,
    ws: Workspace,
    s: Session,
}

fn roundtrip(m: Message) -> Message {
    Message::decode(&m.encode()).unwrap()
}

impl Relay {
    fn new() -> Self {
        Relay { room: SealedRoom::new(Box::new(MemorySealedStore::new())), generation: 1 }
    }

    /// 處理 client 送來的一則訊息：回傳（回給它的, 轉播給其他人的）。
    fn handle(&mut self, from: &str, m: Message) -> (Vec<Message>, Vec<Message>) {
        match roundtrip(m) {
            Message::Pull { docs } => (self.room.pull(&docs, |_| true).unwrap(), vec![]),
            Message::Push { doc, id, sealed } => match self.room.push(&doc, sealed, from, self.generation) {
                Ok((seq, pending)) => {
                    let entry = self.room.store.entries_after(&doc, seq - 1).unwrap();
                    (vec![Message::Ack { id, doc: doc.clone(), seq, pending }], vec![Message::Entries { doc, snapshot: None, entries: entry, pending }])
                }
                Err(e) => (vec![Message::Error { code: "rejected".into(), message: e.to_string() }], vec![]),
            },
            Message::Snapshot { doc, upto, sealed } => {
                self.room.snapshot(&doc, upto, sealed, from, self.generation).unwrap();
                (vec![], vec![])
            }
            other => panic!("relay 收到 {other:?}"),
        }
    }
}

fn wk() -> Key {
    [7u8; 32]
}

impl Client {
    fn new(user: &str) -> (Self, PublicKeys) {
        let keys = AccountKeys::generate();
        let public = keys.public();
        let mut s = Session::new(ROOM, user, keys, b"");
        s.add_workspace_key(1, wk());
        s.set_can_write(true);
        (Client { user: user.into(), ws: ws(), s }, public)
    }

    /// 處理伺服器送來的訊息，回傳要送給伺服器的。
    fn handle(&mut self, msgs: Vec<Message>) -> Vec<Message> {
        let mut out = vec![];
        for m in msgs {
            if let Message::Error { message, .. } = &m {
                panic!("{}: {message}", self.user);
            }
            out.extend(self.s.receive(&mut self.ws, roundtrip(m)).unwrap().replies);
        }
        out
    }

    fn body(&mut self, doc: &str) -> String {
        note_body(self.ws.doc(doc).unwrap())
    }
}

/// 讓每個客戶端都認得其他人的公鑰。
fn introduce(clients: &mut [&mut Client], keys: &[(String, PublicKeys)]) {
    for c in clients.iter_mut() {
        for (u, k) in keys {
            c.s.add_signer(u, *k);
        }
    }
}

/// 送出訊息、處理回覆，直到沒有東西要送；轉播的訊息交給 `others`。
fn exchange(relay: &mut Relay, c: &mut Client, mut to_relay: Vec<Message>, others: &mut [&mut Client]) {
    for _ in 0..10 {
        if to_relay.is_empty() {
            return;
        }
        let mut back = vec![];
        for m in std::mem::take(&mut to_relay) {
            let (reply, broadcast) = relay.handle(&c.user, m);
            back.extend(reply);
            for o in others.iter_mut() {
                let more = o.handle(broadcast.clone());
                // 別人收到轉播後要送的（例如合併）也送出去
                for m in more {
                    relay.handle(&o.user, m);
                }
            }
        }
        to_relay = c.handle(back);
    }
    panic!("來回太多次");
}

fn connect(relay: &mut Relay, c: &mut Client, others: &mut [&mut Client]) {
    let pull = c.s.pull(&mut c.ws).unwrap();
    exchange(relay, c, vec![pull], others);
}

fn live(relay: &mut Relay, c: &mut Client, doc: &str, text: &str, others: &mut [&mut Client]) {
    let u = type_into(&mut c.ws, doc, text);
    let msgs: Vec<Message> = c.s.local(doc, &u).unwrap().into_iter().collect();
    exchange(relay, c, msgs, others);
}

fn setup() -> (Relay, Client, Client) {
    let (mut a, ka) = Client::new("alice");
    let (mut b, kb) = Client::new("bob");
    let keys = vec![("alice".to_string(), ka), ("bob".to_string(), kb)];
    introduce(&mut [&mut a, &mut b], &keys);
    (Relay::new(), a, b)
}

#[test]
fn v3_messages_roundtrip_and_version_byte() {
    let s = Sealed { generation: 3, author: "u1".into(), data: vec![1, 2, 3], sig: vec![9; 64] };
    let msgs = vec![
        Message::Mode { generation: 0 },
        Message::Mode { generation: 7 },
        Message::Pull { docs: vec![("a".into(), 0), ("工作區".into(), 99)] },
        Message::Entries { doc: "a".into(), snapshot: Some((5, s.clone())), entries: vec![(6, s.clone()), (7, s.clone())], pending: 2 },
        Message::Entries { doc: "a".into(), snapshot: None, entries: vec![], pending: 0 },
        Message::PullDone,
        Message::Push { doc: "a".into(), id: 12, sealed: s.clone() },
        Message::Ack { id: 12, doc: "a".into(), seq: 8, pending: 3 },
        Message::Snapshot { doc: "a".into(), upto: 8, sealed: s },
    ];
    for m in msgs {
        let bytes = m.encode();
        assert_eq!(bytes[2], 3, "v3 新增的種類，版本 byte 是 3：{m:?}");
        assert_eq!(Message::decode(&bytes).unwrap(), m);
        // 假裝是 v2：v3 的種類不能用 v2 的版本 byte
        let mut v2 = bytes.clone();
        v2[2] = 2;
        assert!(Message::decode(&v2).is_err());
    }
    // v2 就有的種類一律寫 2，v2 的客戶端讀得懂
    assert_eq!(Message::Update { doc: "a".into(), update: vec![1] }.encode()[2], 2);
    assert_eq!(Message::Welcome { version: 3, room: "r".into() }.encode()[2], 2);
}

#[test]
fn two_clients_sync_through_ciphertext_only() {
    let (mut relay, mut a, mut b) = setup();
    connect(&mut relay, &mut a, &mut []);
    connect(&mut relay, &mut b, &mut []);
    live(&mut relay, &mut a, "n1", "秘密的內容", &mut [&mut b]);
    assert_eq!(b.body("n1"), "秘密的內容");

    // Relay 上只有密文
    let stored = relay.room.store.entries_after("n1", 0).unwrap();
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].1.author, "alice");
    let needle = "秘密".as_bytes();
    assert!(!stored[0].1.data.windows(needle.len()).any(|w| w == needle));

    live(&mut relay, &mut b, "n1", "（b 回覆）", &mut [&mut a]);
    assert_eq!(a.body("n1"), "秘密的內容（b 回覆）");
}

#[test]
fn offline_edits_merge_and_late_joiner_gets_everything() {
    let (mut relay, mut a, mut b) = setup();
    // a 離線時寫好，才第一次連線
    type_into(&mut a.ws, "n1", "a 離線寫的");
    let u = type_into(&mut a.ws, "n2", "第二篇");
    assert!(a.s.local("n2", &u).unwrap().is_none(), "還沒 Pull 完不送");
    connect(&mut relay, &mut a, &mut []);
    // b 也離線寫了 n1
    type_into(&mut b.ws, "n1", "b 離線寫的");
    connect(&mut relay, &mut b, &mut []);
    connect(&mut relay, &mut a, &mut []);
    let (sa, sb) = (a.body("n1"), b.body("n1"));
    assert_eq!(sa, sb);
    assert!(sa.contains("a 離線寫的") && sa.contains("b 離線寫的"), "{sa}");
    assert_eq!(b.body("n2"), "第二篇");

    // 第三個人（同一個帳號的新裝置）從零開始
    let (mut c, _) = Client::new("alice");
    c.s.add_signer("alice", a.s.keys.public());
    c.s.add_signer("bob", b.s.keys.public());
    connect(&mut relay, &mut c, &mut []);
    assert_eq!(c.body("n1"), sa);
    assert_eq!(c.body("n2"), "第二篇");

    // 再連一次：沒有要補的，不會再送 Push
    let pull = a.s.pull(&mut a.ws).unwrap();
    let (reply, _) = relay.handle("alice", pull);
    assert_eq!(reply, vec![Message::PullDone]);
    assert!(a.handle(reply).is_empty());
}

#[test]
fn deletions_made_offline_are_pushed() {
    let (mut relay, mut a, mut b) = setup();
    connect(&mut relay, &mut a, &mut []);
    live(&mut relay, &mut a, "n1", "abcdef", &mut []);
    connect(&mut relay, &mut b, &mut []);
    // a 離線刪掉一段（只有刪除，state vector 不變）
    let d = new_doc();
    d.transact_mut().apply_update(Update::decode_v1(&a.ws.load_doc("n1").unwrap()).unwrap()).unwrap();
    let sv = d.transact().state_vector();
    let t = d.get_or_insert_text(NOTE_BODY);
    t.remove_range(&mut d.transact_mut(), 0, 3);
    let u = d.transact().encode_state_as_update_v1(&sv);
    a.ws.apply_update("n1", &u).unwrap();
    a.s.disconnected();
    assert!(a.s.local("n1", &u).unwrap().is_none());
    // 關掉 App 再打開：dirty 有存下來
    let state = a.s.export_state();
    let keys = AccountKeys::from_bytes(&a.s.keys.to_bytes()).unwrap();
    a.s = Session::new(ROOM, "alice", keys, &state);
    a.s.add_workspace_key(1, wk());
    a.s.set_can_write(true);
    a.s.add_signer("alice", a.s.keys.public());
    connect(&mut relay, &mut a, &mut []);
    connect(&mut relay, &mut b, &mut []);
    assert_eq!(b.body("n1"), "def");
}

#[test]
fn tampered_or_forged_entries_are_rejected() {
    let (mut relay, mut a, mut b) = setup();
    connect(&mut relay, &mut a, &mut []);
    live(&mut relay, &mut a, "n1", "原文", &mut []);
    let (_, entry) = relay.room.store.entries_after("n1", 0).unwrap().remove(0);

    // 內容被改
    let mut bad = entry.clone();
    *bad.data.last_mut().unwrap() ^= 1;
    let m = Message::Entries { doc: "n1".into(), snapshot: None, entries: vec![(1, bad)], pending: 1 };
    assert!(b.s.receive(&mut b.ws, m).is_err());

    // Relay 把作者改成別人
    let mut forged = entry.clone();
    forged.author = "bob".into();
    let m = Message::Entries { doc: "n1".into(), snapshot: None, entries: vec![(1, forged)], pending: 1 };
    assert!(b.s.receive(&mut b.ws, m).is_err());

    // 搬到別的文件
    let m = Message::Entries { doc: "n2".into(), snapshot: None, entries: vec![(1, entry.clone())], pending: 1 };
    assert!(b.s.receive(&mut b.ws, m).is_err());

    // 紀錄冒充快照
    let m = Message::Entries { doc: "n1".into(), snapshot: Some((1, entry.clone())), entries: vec![], pending: 0 };
    assert!(b.s.receive(&mut b.ws, m).is_err());

    // 不認得的作者
    let (mut stranger, _) = Client::new("carol");
    let m = Message::Entries { doc: "n1".into(), snapshot: None, entries: vec![(1, entry.clone())], pending: 1 };
    assert!(stranger.s.receive(&mut stranger.ws, m).is_err());

    // 都失敗了：b 的進度沒有往前，正常的那筆還收得到
    assert_eq!(b.s.docs.get("n1").map(|c| c.seq).unwrap_or(0), 0);
    let m = Message::Entries { doc: "n1".into(), snapshot: None, entries: vec![(1, entry)], pending: 1 };
    b.s.receive(&mut b.ws, m).unwrap();
    assert_eq!(b.body("n1"), "原文");
}

#[test]
fn compaction_replaces_old_entries() {
    let (mut relay, mut a, mut b) = setup();
    connect(&mut relay, &mut a, &mut []);
    connect(&mut relay, &mut b, &mut []);
    for i in 0..COMPACT_AFTER + 5 {
        live(&mut relay, &mut a, "n1", &format!("{i},"), &mut [&mut b]);
    }
    // 第 200 筆被確認時 a 合併：剩下快照之後的幾筆
    let snap = relay.room.store.snapshot("n1").unwrap().expect("要有快照");
    assert_eq!(snap.0, COMPACT_AFTER as u64);
    assert_eq!(relay.room.store.pending("n1").unwrap(), 5);
    assert_eq!(relay.room.store.entries_after("n1", 0).unwrap().len(), 5);
    let expected = a.body("n1");
    assert_eq!(b.body("n1"), expected);

    // 新裝置：收到快照 + 後面幾筆
    let (mut c, _) = Client::new("carol");
    c.s.add_signer("alice", a.s.keys.public());
    let pull = c.s.pull(&mut c.ws).unwrap();
    let (reply, _) = relay.handle("carol", pull);
    assert!(matches!(&reply[0], Message::Entries { snapshot: Some(_), entries, .. } if entries.len() == 5));
    c.handle(reply);
    assert_eq!(c.body("n1"), expected);

    // 已經有更新的快照：舊的被拒絕
    let old = a.s.seal(Purpose::Snapshot, "n1", &a.ws.diff_for("n1", &[]).unwrap()).unwrap();
    assert!(relay.room.snapshot("n1", 10, old.clone(), "alice", 1).is_err());
    assert!(relay.room.snapshot("n1", 9999, old, "alice", 1).is_err(), "超過最後一筆");
}

#[test]
fn rotated_keys_old_entries_still_readable_old_generation_rejected() {
    let (mut relay, mut a, mut b) = setup();
    connect(&mut relay, &mut a, &mut []);
    live(&mut relay, &mut a, "n1", "第一代", &mut []);
    // 換金鑰：Relay 只收第二代
    relay.generation = 2;
    let u = type_into(&mut a.ws, "n1", "還用舊金鑰");
    let push = a.s.local("n1", &u).unwrap().unwrap();
    let (reply, _) = relay.handle("alice", push);
    assert!(matches!(&reply[0], Message::Error { .. }));
    // 拿到新金鑰後重新連線，差異會用第二代送出
    a.s.add_workspace_key(2, [8u8; 32]);
    a.s.disconnected();
    connect(&mut relay, &mut a, &mut []);
    let entries = relay.room.store.entries_after("n1", 0).unwrap();
    assert_eq!(entries.iter().map(|(_, s)| s.generation).collect::<Vec<_>>(), vec![1, 2]);

    // b 兩代都有：都讀得到
    b.s.add_workspace_key(2, [8u8; 32]);
    connect(&mut relay, &mut b, &mut []);
    assert_eq!(b.body("n1"), "第一代還用舊金鑰");
    // 只有第二代的人讀不到第一代的紀錄（例如之後才加入的人要靠新快照）
    let (mut late, _) = Client::new("late");
    late.s.workspace_keys.clear();
    late.s.add_workspace_key(2, [8u8; 32]);
    late.s.add_signer("alice", a.s.keys.public());
    let pull = late.s.pull(&mut late.ws).unwrap();
    let (reply, _) = relay.handle("late", pull);
    assert!(late.s.receive(&mut late.ws, reply[0].clone()).is_err());
}

#[test]
fn viewer_does_not_push() {
    let (mut relay, mut a, mut b) = setup();
    b.s.set_can_write(false);
    connect(&mut relay, &mut a, &mut []);
    live(&mut relay, &mut a, "n1", "給 viewer 看", &mut []);
    type_into(&mut b.ws, "n1", "viewer 偷改");
    connect(&mut relay, &mut b, &mut []);
    assert!(b.body("n1").contains("給 viewer 看"));
    let u = type_into(&mut b.ws, "n1", "!");
    assert!(b.s.local("n1", &u).unwrap().is_none());
    assert_eq!(relay.room.store.entries_after("n1", 0).unwrap().len(), 1);
}

#[test]
fn relay_only_sends_readable_docs() {
    let (mut relay, mut a, _) = setup();
    connect(&mut relay, &mut a, &mut []);
    live(&mut relay, &mut a, "n1", "1", &mut []);
    live(&mut relay, &mut a, "n2", "2", &mut []);
    let out = relay.room.pull(&[], |d| d == "n2").unwrap();
    assert_eq!(out.len(), 2);
    assert!(matches!(&out[0], Message::Entries { doc, .. } if doc == "n2"));
    assert!(relay.room.pull(&[("../x".into(), 0)], |_| true).is_err());
}

#[test]
fn awareness_header_stays_readable() {
    let (_, a, b) = setup();
    // presence.ts 的格式：varuint 格式版本、varuint 旗標、varString 文件 ID、y-protocols 的 awareness update
    let mut payload = vec![];
    yrs::encoding::write::Write::write_var(&mut payload, 1u32);
    yrs::encoding::write::Write::write_var(&mut payload, 2u32);
    yrs::encoding::write::Write::write_string(&mut payload, "n1");
    payload.extend_from_slice(b"cursor at 42, name Alice");
    let sealed = a.s.seal_awareness(&payload).unwrap();
    let (header, doc) = awareness_header(&sealed).unwrap();
    assert_eq!(doc, "n1", "Relay 還讀得到文件 ID");
    assert_eq!(&sealed[..header], &payload[..header]);
    assert!(!sealed.windows(5).any(|w| w == b"Alice"));
    assert_eq!(b.s.open_awareness(&sealed).unwrap(), payload);
    let mut bad = sealed.clone();
    *bad.last_mut().unwrap() ^= 1;
    assert!(b.s.open_awareness(&bad).is_err());
}

#[test]
fn blobs() {
    let k1 = wk();
    let id = "ab".repeat(32);
    let relay_id = blob_relay_id(&k1, &id);
    assert_eq!(relay_id.len(), 64);
    assert_ne!(relay_id, id);
    assert_eq!(relay_id, blob_relay_id(&k1, &id));
    assert_ne!(relay_id, blob_relay_id(&[1u8; 32], &id));
    let sealed = seal_blob(&[8u8; 32], 2, &id, b"png bytes");
    let keys = |g: u32| (g == 2).then_some([8u8; 32]);
    assert_eq!(open_blob(keys, &id, &sealed).unwrap(), b"png bytes");
    assert!(open_blob(keys, &"cd".repeat(32), &sealed).is_err(), "搬到別的 ID");
    assert!(open_blob(|_| None, &id, &sealed).is_err());
}

#[test]
fn guest_reads_and_writes_only_shared_docs() {
    let (mut relay, mut a, _) = setup();
    connect(&mut relay, &mut a, &mut []);
    live(&mut relay, &mut a, "n1", "分享的", &mut []);
    live(&mut relay, &mut a, "n2", "沒分享的", &mut []);

    // 訪客：沒有工作區金鑰，只有 n1 的 DK（成員包給他的一包）
    let gk = AccountKeys::generate();
    let gpub = gk.public();
    let mut g = Client { user: "guest".into(), ws: ws(), s: Session::new(ROOM, "guest", gk, b"") };
    g.s.add_signer("alice", a.s.keys.public());
    a.s.add_signer("guest", gpub);
    let bundle = GuestBundle { keys: [(1, crypto::doc_key(&wk(), 1, "n1"))].into(), relay: None };
    assert!(g.s.open_guest_item("g1:doc:n1", &crypto::seal(&gpub, &serde_json::to_vec(&bundle).unwrap())).unwrap());
    assert!(!g.s.add_guest_bundle("g1:doc:n1", &bundle), "同一包再加一次不算新的");
    g.s.set_generation(1);
    g.s.set_writable(["n1".to_string()]);
    assert!(!g.s.is_member());
    assert!(g.s.has_doc_key("n1") && !g.s.has_doc_key("n2"));

    // Relay 只送 n1（權限由 Relay 擋）
    let pull = g.s.pull(&mut g.ws).unwrap();
    let Message::Pull { docs } = pull else { panic!() };
    let out = relay.room.pull(&docs, |d| d == "n1").unwrap();
    g.handle(out);
    assert_eq!(g.body("n1"), "分享的");
    // 送 n2 的密文來也解不開
    let n2 = relay.room.store.entries_after("n2", 0).unwrap();
    assert!(g.s.receive(&mut g.ws, Message::Entries { doc: "n2".into(), snapshot: None, entries: n2, pending: 1 }).is_err());

    // 可以編輯 n1：送出；n2 沒有權限、也沒有金鑰：不送（本地的修改不會讓整個同步失敗）
    let u = type_into(&mut g.ws, "n1", "（訪客）");
    let push = g.s.local("n1", &u).unwrap().expect("可以編輯的文件要送出");
    let (reply, broadcast) = relay.handle("guest", push);
    assert!(matches!(reply[0], Message::Ack { .. }));
    a.handle(broadcast);
    assert_eq!(a.body("n1"), "分享的（訪客）");
    let u = type_into(&mut g.ws, "n2", "x");
    assert!(g.s.local("n2", &u).unwrap().is_none());

    // 標題：成員加密、訪客解得開分享的那一頁
    let meta = a.s.seal_meta("n1", br#"{"title":"T"}"#).unwrap();
    assert_eq!(g.s.open_meta("n1", &meta).unwrap(), br#"{"title":"T"}"#);
    assert!(g.s.open_meta("n2", &a.s.seal_meta("n2", b"{}").unwrap()).is_err());
}

#[test]
fn guest_upload_through_inbox() {
    let inbox = inbox_keys(&wk(), 1);
    assert_eq!(inbox.public(), inbox_keys(&wk(), 1).public(), "成員算得出同一把");
    assert_ne!(inbox.public(), inbox_keys(&wk(), 2).public());
    let plain = crate::blob::blob_id(b"guest png");
    let (relay, sealed, record) = seal_guest_upload(&inbox.public(), &plain, b"guest png");
    assert_eq!(relay, crate::blob::blob_id(&sealed));
    assert!(!sealed.windows(5).any(|w| w == b"guest"));
    let r = open_inbox(&inbox, &record).unwrap();
    assert_eq!((r.plain.as_str(), r.relay.as_str()), (plain.as_str(), relay.as_str()));
    assert_eq!(open_guest_upload(&r, &sealed).unwrap(), b"guest png");
    assert!(open_inbox(&inbox_keys(&wk(), 2), &record).is_err(), "別代的收件匣打不開");
    let mut other = r.clone();
    other.plain = crate::blob::blob_id(b"x");
    assert!(open_guest_upload(&other, &sealed).is_err(), "綁定明文 ID");
}
