use thiserror::Error;

#[derive(Debug, Error)]
pub enum Error {
    #[error("無效的 CRDT update：{0}")]
    InvalidUpdate(String),
    #[error("儲存層錯誤：{0}")]
    Store(String),
    #[error("找不到：{0}")]
    NotFound(String),
    #[error("無效的參數：{0}")]
    Invalid(String),
}

pub type Result<T> = std::result::Result<T, Error>;
