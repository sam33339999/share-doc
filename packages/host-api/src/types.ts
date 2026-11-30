// Host API 的資料型別。Rust 端對應的 struct 在 crates/core（serde camelCase）。

export type NodeKind = 'folder' | 'note' | 'database'

export interface WorkspaceInfo {
  id: string
  name: string
  createdAt: number
  /** 有設定同步時才有。 */
  sync?: SyncConfig
  /** 桌面版：鏡像資料夾的位置（有開啟時才有）。 */
  mirror?: string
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

/** 同步到 Relay 的設定（每個 workspace 各一份）。 */
export interface SyncConfig {
  /** Relay 的 WebSocket 位址，例如 ws://127.0.0.1:8787/sync */
  url: string
  /** Relay 上的 room（同一個 room 的客戶端互相同步）。 */
  room: string
}

/**
 * 同步狀態：
 * - off：沒有設定 Relay
 * - connecting：連線中（或等待重新連線）
 * - online：已連線，修改會即時送出
 * - offline：連不上，稍後自動重試；離線期間的修改在下次連線時補齊
 * - error：伺服器拒絕（協定版本、room 不合法），不會自動重試
 */
export type SyncState = 'off' | 'connecting' | 'online' | 'offline' | 'error'

export interface SyncStatus {
  state: SyncState
  message?: string
}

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
