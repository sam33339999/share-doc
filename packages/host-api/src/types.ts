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

export type { Computed } from './generated/Computed'
export type { FormulaCheck } from './generated/FormulaCheck'
export type { Group } from './generated/Group'
export type { RelationLink } from './generated/RelationLink'
export type { ViewResult } from './generated/ViewResult'
export type { GifInfo } from './generated/GifInfo'
export type { GifThumbsMeta } from './generated/GifThumbsMeta'
export type { HitKind } from './generated/HitKind'
export type { SearchHit } from './generated/SearchHit'
export type { Backlink } from './generated/Backlink'
