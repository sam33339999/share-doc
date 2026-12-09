//! share-doc core：文件模型、儲存介面、工作區管理。
//!
//! 這個 crate 不直接碰 IO；持久化透過 [`store::Store`] 介面注入。

pub mod blob;
pub mod cards;
pub mod crypto;
pub mod e2ee;
pub mod engine;
pub mod db;
pub mod media;
pub mod error;
pub mod gc;
pub mod history;
pub mod labels;
pub mod links;
pub mod schema;
pub mod search;
pub mod tasks;
pub mod transfer;
pub mod notion;
pub mod obsidian;
pub mod store;
pub mod sync;
pub mod workspace;

pub use error::{Error, Result};
pub use store::{MemoryStore, NullStore, Store};
pub use workspace::Workspace;
