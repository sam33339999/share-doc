//! CRDT 收斂測試：兩個副本各自做隨機修改，交換 update 之後必須完全一致。
//! 現在 MVP 只在本地使用，但之後做同步時正確性就靠這個保證。

use proptest::prelude::*;
use sd_core::schema::{encode_state, new_doc, new_doc_with_client, NOTE_BODY, NOTE_PROPS};
use sd_core::{MemoryStore, Workspace};
use yrs::updates::decoder::Decode;
use yrs::{Doc, GetString, Map, ReadTxn, StateVector, Text, Transact, Update};

#[derive(Debug, Clone)]
enum Op {
    Insert(u32, String),
    Delete(u32, u32),
    SetProp(String, f64),
}

fn op() -> impl Strategy<Value = Op> {
    prop_oneof![
        (any::<u32>(), "[a-z中文 ]{1,4}").prop_map(|(p, s)| Op::Insert(p, s)),
        (any::<u32>(), 1u32..4).prop_map(|(p, n)| Op::Delete(p, n)),
        ("[abc]", -1.0e9f64..1.0e9).prop_map(|(k, v)| Op::SetProp(k, v)),
    ]
}

fn apply(doc: &Doc, ops: &[Op]) {
    let text = doc.get_or_insert_text(NOTE_BODY);
    let props = doc.get_or_insert_map(NOTE_PROPS);
    for op in ops {
        let mut txn = doc.transact_mut();
        let len = text.len(&txn);
        match op {
            Op::Insert(p, s) => text.insert(&mut txn, p % (len + 1), s),
            Op::Delete(p, n) if len > 0 => {
                let at = p % len;
                text.remove_range(&mut txn, at, (*n).min(len - at));
            }
            Op::Delete(..) => {}
            Op::SetProp(k, v) => {
                props.insert(&mut txn, k.as_str(), *v);
            }
        }
    }
}

fn sync(from: &Doc, to: &Doc) {
    let sv = to.transact().state_vector();
    let diff = from.transact().encode_state_as_update_v1(&sv);
    to.transact_mut().apply_update(Update::decode_v1(&diff).unwrap()).unwrap();
}

fn snapshot(doc: &Doc) -> (String, Vec<(String, String)>) {
    let text = doc.get_or_insert_text(NOTE_BODY);
    let props = doc.get_or_insert_map(NOTE_PROPS);
    let txn = doc.transact();
    let mut p: Vec<_> = props.iter(&txn).map(|(k, v)| (k.to_string(), v.to_string(&txn))).collect();
    p.sort();
    (text.get_string(&txn), p)
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(200))]

    #[test]
    fn concurrent_edits_converge(base in prop::collection::vec(op(), 0..10),
                                 a in prop::collection::vec(op(), 0..20),
                                 b in prop::collection::vec(op(), 0..20)) {
        let x = new_doc_with_client(1);
        let y = new_doc_with_client(2);
        apply(&x, &base);
        sync(&x, &y);
        apply(&x, &a);
        apply(&y, &b);
        sync(&x, &y);
        sync(&y, &x);
        prop_assert_eq!(snapshot(&x), snapshot(&y));
    }

    /// 透過 Workspace（持久化 + 重新載入）套用，結果要和直接合併相同，跟 update 的到達順序無關。
    #[test]
    fn workspace_order_independent(a in prop::collection::vec(op(), 1..15),
                                   b in prop::collection::vec(op(), 1..15)) {
        let x = new_doc_with_client(1);
        let y = new_doc_with_client(2);
        apply(&x, &a);
        apply(&y, &b);
        let ux = x.transact().encode_state_as_update_v1(&StateVector::default());
        let uy = y.transact().encode_state_as_update_v1(&StateVector::default());

        let mut w1 = Workspace::open(Box::new(MemoryStore::new()));
        w1.apply_update("n", &ux).unwrap();
        w1.apply_update("n", &uy).unwrap();
        let mut w2 = Workspace::open(Box::new(MemoryStore::new()));
        w2.apply_update("n", &uy).unwrap();
        w2.apply_update("n", &ux).unwrap();

        let s1 = snapshot(w1.doc("n").unwrap());
        let s2 = snapshot(w2.doc("n").unwrap());
        prop_assert_eq!(&s1, &s2);

        // 重新從狀態載入也要一致
        let reload = new_doc();
        let st = encode_state(w1.doc("n").unwrap());
        reload.transact_mut().apply_update(Update::decode_v1(&st).unwrap()).unwrap();
        prop_assert_eq!(snapshot(&reload), s1);
    }
}
