//! E2EE 用的密碼學基本元件（設計見 docs/architecture.md 第 6 節）。
//!
//! - 對稱加密：XChaCha20-Poly1305（24 bytes 隨機 nonce，不用擔心重複）
//! - 把金鑰交給某個人：X25519 sealed box（臨時金鑰對 + HKDF + XChaCha20-Poly1305）
//! - 簽章：Ed25519
//! - 衍生：HKDF-SHA256（文件金鑰、恢復碼金鑰）
//! - 恢復碼：BIP39 英文單字表的 24 個字（256 bits 熵）
//!
//! 所有密文都以一個格式版本 byte 開頭（目前是 [`FORMAT`]），之後換演算法時舊資料還認得出來。
//! 這個模組只處理位元組，不碰 IO；金鑰要存在哪裡由各平台決定。

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use hkdf::Hkdf;
use sha2::Sha256;
use x25519_dalek::{PublicKey as BoxPublic, StaticSecret};
use zeroize::{Zeroize, Zeroizing};

use crate::{Error, Result};

/// 密文格式版本。
pub const FORMAT: u8 = 1;
pub const KEY_LEN: usize = 32;
const NONCE_LEN: usize = 24;
const TAG_LEN: usize = 16;
/// 恢復碼的字數。
pub const RECOVERY_WORDS: usize = 24;

pub type Key = [u8; KEY_LEN];

fn bad(what: &str) -> Error {
    Error::Invalid(format!("加密資料錯誤：{what}"))
}

/// 密碼學等級的隨機值。
pub fn random<const N: usize>() -> [u8; N] {
    let mut buf = [0u8; N];
    getrandom::fill(&mut buf).expect("系統沒有可用的亂數來源");
    buf
}

/// 新的對稱金鑰（工作區金鑰、圖片金鑰、連結金鑰）。
pub fn generate_key() -> Key {
    random()
}

fn cipher(key: &Key) -> XChaCha20Poly1305 {
    XChaCha20Poly1305::new_from_slice(key).expect("金鑰長度固定是 32 bytes")
}

/// 對稱加密：`FORMAT | nonce(24) | 密文 + tag`。`aad` 不加密但會被驗證（例如 room、文件 ID、世代），
/// 密文被搬到別的地方用就解不開。
pub fn encrypt(key: &Key, aad: &[u8], plaintext: &[u8]) -> Vec<u8> {
    let nonce: [u8; NONCE_LEN] = random();
    let ct = cipher(key)
        .encrypt(&XNonce::from(nonce), Payload { msg: plaintext, aad })
        .expect("XChaCha20-Poly1305 加密不會失敗");
    let mut out = Vec::with_capacity(1 + NONCE_LEN + ct.len());
    out.push(FORMAT);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ct);
    out
}

/// [`encrypt`] 的反向。金鑰不對、`aad` 不對或內容被改過都會失敗。
pub fn decrypt(key: &Key, aad: &[u8], data: &[u8]) -> Result<Vec<u8>> {
    if data.len() < 1 + NONCE_LEN + TAG_LEN {
        return Err(bad("長度不足"));
    }
    if data[0] != FORMAT {
        return Err(bad(&format!("不認得的格式版本 {}", data[0])));
    }
    let nonce: [u8; NONCE_LEN] = data[1..1 + NONCE_LEN].try_into().expect("長度已檢查");
    cipher(key)
        .decrypt(&XNonce::from(nonce), Payload { msg: &data[1 + NONCE_LEN..], aad })
        .map_err(|_| bad("解不開（金鑰不對或內容被改過）"))
}

fn hkdf(ikm: &[u8], info: &[&[u8]]) -> Key {
    let mut okm = [0u8; KEY_LEN];
    let info: Vec<u8> = info.concat();
    Hkdf::<Sha256>::new(None, ikm).expand(&info, &mut okm).expect("32 bytes 在 HKDF 的上限內");
    okm
}

/// 文件金鑰 = HKDF(工作區金鑰, 世代, 文件 ID)。成員用工作區金鑰自己算；訪客只拿到分享給他的那幾把。
/// 文件金鑰外流不會洩漏工作區金鑰和其他文件。
pub fn doc_key(workspace_key: &Key, generation: u32, doc_id: &str) -> Key {
    hkdf(workspace_key, &[b"share-doc doc key v1\0", &generation.to_be_bytes(), doc_id.as_bytes()])
}

/// 帳號的公鑰：X25519（收別人包給自己的金鑰）+ Ed25519（驗證自己的簽章）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PublicKeys {
    pub box_key: [u8; 32],
    pub sign_key: [u8; 32],
}

impl PublicKeys {
    pub fn to_bytes(&self) -> [u8; 64] {
        let mut out = [0u8; 64];
        out[..32].copy_from_slice(&self.box_key);
        out[32..].copy_from_slice(&self.sign_key);
        out
    }

    pub fn from_bytes(b: &[u8]) -> Result<Self> {
        if b.len() != 64 {
            return Err(bad("公鑰長度不對"));
        }
        let keys = PublicKeys { box_key: b[..32].try_into().unwrap(), sign_key: b[32..].try_into().unwrap() };
        VerifyingKey::from_bytes(&keys.sign_key).map_err(|_| bad("簽章公鑰無效"))?;
        Ok(keys)
    }

    /// 給人看的指紋（比對兩台裝置是不是同一個帳號用）：SHA-256 前 8 bytes 的十六進位。
    pub fn fingerprint(&self) -> String {
        use sha2::Digest;
        hex::encode(&Sha256::digest(self.to_bytes())[..8])
    }
}

/// 帳號的私鑰。離開記憶體時清零。
pub struct AccountKeys {
    box_secret: StaticSecret,
    sign_secret: SigningKey,
}

impl AccountKeys {
    pub fn generate() -> Self {
        let mut b: [u8; 64] = random();
        let keys = Self::from_parts(b[..32].try_into().unwrap(), b[32..].try_into().unwrap());
        b.zeroize();
        keys
    }

    fn from_parts(box_secret: [u8; 32], sign_secret: [u8; 32]) -> Self {
        AccountKeys { box_secret: StaticSecret::from(box_secret), sign_secret: SigningKey::from_bytes(&sign_secret) }
    }

    /// 64 bytes：X25519 私鑰 + Ed25519 私鑰。
    pub fn from_bytes(b: &[u8]) -> Result<Self> {
        if b.len() != 64 {
            return Err(bad("私鑰長度不對"));
        }
        Ok(Self::from_parts(b[..32].try_into().unwrap(), b[32..].try_into().unwrap()))
    }

    pub fn to_bytes(&self) -> Zeroizing<Vec<u8>> {
        let mut out = Zeroizing::new(Vec::with_capacity(64));
        out.extend_from_slice(self.box_secret.as_bytes());
        out.extend_from_slice(&self.sign_secret.to_bytes());
        out
    }

    pub fn public(&self) -> PublicKeys {
        PublicKeys { box_key: BoxPublic::from(&self.box_secret).to_bytes(), sign_key: self.sign_secret.verifying_key().to_bytes() }
    }

    /// 打開別人用 [`seal`] 包給自己的東西。
    pub fn open(&self, sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        if sealed.len() < 1 + 32 {
            return Err(bad("長度不足"));
        }
        if sealed[0] != FORMAT {
            return Err(bad(&format!("不認得的格式版本 {}", sealed[0])));
        }
        let eph: [u8; 32] = sealed[1..33].try_into().unwrap();
        let me = BoxPublic::from(&self.box_secret).to_bytes();
        let shared = self.box_secret.diffie_hellman(&BoxPublic::from(eph));
        let key = Zeroizing::new(seal_key(shared.as_bytes(), &eph, &me));
        Ok(Zeroizing::new(decrypt(&key, b"share-doc seal v1", &sealed[33..])?))
    }

    pub fn sign(&self, msg: &[u8]) -> [u8; 64] {
        self.sign_secret.sign(msg).to_bytes()
    }
}

fn seal_key(shared: &[u8; 32], eph: &[u8; 32], recipient: &[u8; 32]) -> Key {
    hkdf(shared, &[b"share-doc seal v1\0", eph, recipient])
}

/// 把 `plaintext`（通常是一把金鑰）包給持有 `recipient` 私鑰的人：`FORMAT | 臨時公鑰(32) | encrypt(...)`。
/// 包的人不用有自己的金鑰，也無法事後再打開。
pub fn seal(recipient: &PublicKeys, plaintext: &[u8]) -> Vec<u8> {
    let eph_secret = StaticSecret::from(random::<32>());
    let eph = BoxPublic::from(&eph_secret).to_bytes();
    let shared = eph_secret.diffie_hellman(&BoxPublic::from(recipient.box_key));
    let key = Zeroizing::new(seal_key(shared.as_bytes(), &eph, &recipient.box_key));
    let mut out = Vec::with_capacity(1 + 32 + 1 + NONCE_LEN + plaintext.len() + TAG_LEN);
    out.push(FORMAT);
    out.extend_from_slice(&eph);
    out.extend_from_slice(&encrypt(&key, b"share-doc seal v1", plaintext));
    out
}

/// 驗證 [`AccountKeys::sign`] 的簽章。
pub fn verify(signer: &PublicKeys, msg: &[u8], sig: &[u8]) -> bool {
    let Ok(sig) = <[u8; 64]>::try_from(sig) else { return false };
    let Ok(vk) = VerifyingKey::from_bytes(&signer.sign_key) else { return false };
    vk.verify(msg, &Signature::from_bytes(&sig)).is_ok()
}

/// 產生新的恢復碼：24 個英文單字，用空白分開。
pub fn generate_recovery_code() -> String {
    let mut entropy: [u8; 32] = random();
    let code = bip39::Mnemonic::from_entropy(&entropy).expect("32 bytes 是合法的熵長度").to_string();
    entropy.zeroize();
    code
}

/// 從恢復碼算出加密備份用的金鑰。大小寫、多餘的空白都不影響；字打錯或順序錯會失敗（BIP39 有檢查碼）。
pub fn recovery_key(code: &str) -> Result<Key> {
    let normalized = code.split_whitespace().map(str::to_lowercase).collect::<Vec<_>>().join(" ");
    let m = bip39::Mnemonic::parse_normalized(&normalized).map_err(|e| Error::Invalid(format!("恢復碼不對：{e}")))?;
    if m.word_count() != RECOVERY_WORDS {
        return Err(Error::Invalid(format!("恢復碼要有 {RECOVERY_WORDS} 個字")));
    }
    let entropy = Zeroizing::new(m.to_entropy());
    Ok(hkdf(&entropy, &[b"share-doc recovery v1"]))
}

/// 用恢復碼的金鑰加密帳號私鑰，備份到 Relay。
pub fn backup_account(keys: &AccountKeys, recovery: &Key) -> Vec<u8> {
    encrypt(recovery, b"share-doc account backup v1", &keys.to_bytes())
}

/// [`backup_account`] 的反向。
pub fn restore_account(backup: &[u8], recovery: &Key) -> Result<AccountKeys> {
    let raw = Zeroizing::new(decrypt(recovery, b"share-doc account backup v1", backup).map_err(|_| Error::Invalid("恢復碼和這個帳號的備份對不上".into()))?);
    AccountKeys::from_bytes(&raw)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn symmetric_roundtrip_and_tamper() {
        let k = generate_key();
        let ct = encrypt(&k, b"room/doc/1", b"hello");
        assert_eq!(decrypt(&k, b"room/doc/1", &ct).unwrap(), b"hello");
        // aad 不同（搬到別的文件）
        assert!(decrypt(&k, b"room/other/1", &ct).is_err());
        // 金鑰不同
        assert!(decrypt(&generate_key(), b"room/doc/1", &ct).is_err());
        // 內容被改
        let mut bad = ct.clone();
        *bad.last_mut().unwrap() ^= 1;
        assert!(decrypt(&k, b"room/doc/1", &bad).is_err());
        // 同樣內容每次加密都不一樣（隨機 nonce）
        assert_ne!(encrypt(&k, b"", b"x"), encrypt(&k, b"", b"x"));
        assert!(decrypt(&k, b"", &[FORMAT]).is_err());
        let mut v2 = ct;
        v2[0] = 2;
        assert!(decrypt(&k, b"room/doc/1", &v2).is_err());
    }

    #[test]
    fn doc_keys_differ_by_doc_and_generation() {
        let wk = generate_key();
        assert_eq!(doc_key(&wk, 1, "a"), doc_key(&wk, 1, "a"));
        assert_ne!(doc_key(&wk, 1, "a"), doc_key(&wk, 1, "b"));
        assert_ne!(doc_key(&wk, 1, "a"), doc_key(&wk, 2, "a"));
        assert_ne!(doc_key(&wk, 1, "a"), doc_key(&generate_key(), 1, "a"));
    }

    #[test]
    fn seal_only_opens_for_recipient() {
        let alice = AccountKeys::generate();
        let bob = AccountKeys::generate();
        let sealed = seal(&alice.public(), b"workspace key");
        assert_eq!(&alice.open(&sealed).unwrap()[..], b"workspace key");
        assert!(bob.open(&sealed).is_err());
        let mut bad = sealed.clone();
        bad[5] ^= 1; // 改臨時公鑰
        assert!(alice.open(&bad).is_err());
    }

    #[test]
    fn signatures() {
        let a = AccountKeys::generate();
        let sig = a.sign(b"update");
        assert!(verify(&a.public(), b"update", &sig));
        assert!(!verify(&a.public(), b"other", &sig));
        assert!(!verify(&AccountKeys::generate().public(), b"update", &sig));
        assert!(!verify(&a.public(), b"update", &sig[..63]));
    }

    #[test]
    fn account_keys_roundtrip() {
        let a = AccountKeys::generate();
        let b = AccountKeys::from_bytes(&a.to_bytes()).unwrap();
        assert_eq!(a.public(), b.public());
        let p = PublicKeys::from_bytes(&a.public().to_bytes()).unwrap();
        assert_eq!(p, a.public());
        assert_eq!(p.fingerprint().len(), 16);
        assert!(PublicKeys::from_bytes(&[0u8; 10]).is_err());
        assert!(AccountKeys::from_bytes(&[0u8; 63]).is_err());
    }

    #[test]
    fn recovery_code_backup() {
        let code = generate_recovery_code();
        assert_eq!(code.split(' ').count(), RECOVERY_WORDS);
        let keys = AccountKeys::generate();
        let backup = backup_account(&keys, &recovery_key(&code).unwrap());
        // 大小寫、多餘空白不影響
        let messy = format!("  {}  ", code.to_uppercase().replace(' ', "   "));
        let restored = restore_account(&backup, &recovery_key(&messy).unwrap()).unwrap();
        assert_eq!(restored.public(), keys.public());
        // 換掉一個字：檢查碼通常會擋下；就算剛好通過也解不開備份
        let mut words: Vec<&str> = code.split(' ').collect();
        words[3] = if words[3] == "abandon" { "ability" } else { "abandon" };
        match recovery_key(&words.join(" ")) {
            Err(_) => {}
            Ok(k) => assert!(restore_account(&backup, &k).is_err()),
        }
        // 字數不對
        assert!(recovery_key("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about").is_err());
        assert!(recovery_key("not words").is_err());
    }
}
