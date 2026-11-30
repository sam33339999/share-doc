// Host API 的資料型別。Rust 端對應的 struct 在 crates/core（serde camelCase）。

export type NodeKind = 'folder' | 'note' | 'database'

export interface WorkspaceInfo {
  id: string
  name: string
  createdAt: number
}

export interface BlobRef {
  id: string
  mime: string
  size: number
}

export interface Blob {
  mime: string
  data: Uint8Array
}

export type Platform = 'desktop' | 'web'
