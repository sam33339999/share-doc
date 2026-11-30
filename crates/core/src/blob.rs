use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// 以內容雜湊命名的 blob 參照。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct BlobRef {
    pub id: String,
    pub mime: String,
    pub size: u32,
}

/// 非 E2EE workspace 的 blob ID：`sha256(內容)` 的十六進位字串。
pub fn blob_id(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

/// 只允許 64 個十六進位字元，避免被當成路徑使用時出問題。
pub fn is_valid_blob_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn id_is_stable_and_valid() {
        let id = blob_id(b"hello");
        assert_eq!(id, "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
        assert!(is_valid_blob_id(&id));
        assert!(!is_valid_blob_id("../etc/passwd"));
        assert!(!is_valid_blob_id(&id.to_uppercase()));
    }
}
