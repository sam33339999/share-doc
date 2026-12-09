// Host API 的資料型別。Rust 端對應的 struct 在 crates/core（serde camelCase）。

export type NodeKind = 'folder' | 'note' | 'database' | 'html'

export interface WorkspaceInfo {
  id: string
  name: string
  createdAt: number
  /** 有設定同步時才有。 */
  sync?: SyncConfig
  /** 桌面版：鏡像資料夾的位置（有開啟時才有）。 */
  mirror?: string
  /** 有設定 GitHub 匯出時才有（token 另外存，不在這裡）。 */
  github?: GitHubLink
}

/** 工作區連到哪個 GitHub repo。 */
export interface GitHubLink {
  /** owner/name */
  repo: string
  /** 空字串代表 repo 的預設分支。 */
  branch: string
  /** 停止編輯一段時間後自動推送。 */
  autoPush: boolean
  lastPush?: { commit: string; url: string; at: number }
  lastError?: string
}

export interface GitHubConfig extends GitHubLink {
  /** 有沒有存 token（token 本身不會傳到 UI）。 */
  hasToken: boolean
}

export interface GitHubSettings {
  repo: string
  branch: string
  autoPush: boolean
  /** undefined：沿用已經存的 token；空字串：刪掉 token。 */
  token?: string
}

export interface GitHubPushResult {
  /** false：跟 GitHub 上的內容一樣，沒有新的 commit。 */
  changed: boolean
  commit: string
  branch: string
  url: string
  uploaded: number
  removed: number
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

/**
 * 一個 blob（file 欄位的檔案）的同步狀態：
 * - synced：本機有，Relay 也有
 * - pending：本機有，還沒上傳到 Relay（離線時加的，連上後會補傳）
 * - remote：本機沒有，Relay 有（打開時下載）
 * - missing：本機和 Relay 都沒有（別人還沒上傳）
 * - local：沒有開同步，只在這台
 */
export type BlobStatus = 'synced' | 'pending' | 'remote' | 'missing' | 'local'

/** 清掉沒人用的 blob 的結果（規則見 crates/core/src/gc.rs）。 */
export interface BlobGcReport {
  /** 還有人用的 blob 數量。 */
  used: number
  /** 沒人用、還在寬限期內的 blob 數量（包括這次剛發現的）。 */
  pending: number
  /** 這次刪掉的 blob。 */
  deleted: string[]
  /** 刪掉的加起來多大（位元組）。 */
  freed: number
}

export interface SyncStatus {
  state: SyncState
  message?: string
  /**
   * 錯誤的種類（state = error 時）：auth = 沒登入或登入失效、forbidden = 不是這個工作區的成員、
   * version = App 或 Relay 的版本太舊。UI 依此決定要不要顯示登入。
   * E2EE：e2ee-locked = 這台裝置還沒有帳號金鑰（要設定或用恢復碼還原）、
   * e2ee-no-key = 還沒有人把工作區金鑰給你（等其他成員上線）。
   */
  code?: string
  /** 連上之後，自己在這個工作區的角色（Relay 送的 Access）。viewer 只能檢視。訪客（只有單篇權限）沒有。 */
  role?: Role
  /** 訪客：不是成員，只看得到分享給自己的頁面（Relay 不送檔案樹，側欄的頁面清單另外向 Relay 要）。 */
  guest?: boolean
  /** 單篇權限：文件 ID → 角色。成員只列出比工作區角色高的；訪客是全部能存取的文件（包括資料庫的每一列）。 */
  docs?: Record<string, Role>
  /** 每收到一次 Access 加一（訪客看得到的頁面標題改了也會再送一次），用來知道要重新抓清單。 */
  accessRev?: number
  /** 端對端加密的工作區：目前的金鑰世代（明文的工作區沒有）。 */
  e2ee?: number
}

/** 這台 Relay 上自己的端對端加密（E2EE）狀態。 */
export interface E2eeAccountStatus {
  /** Relay 上有帳號金鑰（在某台裝置設定過）。 */
  configured: boolean
  /** 這台裝置有對應的私鑰。 */
  unlocked: boolean
  /** 帳號公鑰的指紋（給人比對兩台裝置是不是同一把）。 */
  fingerprint?: string
}

/** 訪客側欄的一個頁面（`GET /api/rooms/{room}/shared`）。parent 不在清單裡時是空字串。 */
export interface RelaySharedNode {
  id: string
  kind: NodeKind
  title: string
  parent: string
  order: string
  role: Role
}

/** 某一頁分享給了誰（只有擁有者看得到）。link：分享連結開著的話是它給的權限。 */
export interface RelayDocShares {
  users: { userId: string; email: string; name: string; role: Role }[]
  link: Role | null
}

// ── Relay 的帳號和權限 ──

export type Role = 'owner' | 'editor' | 'viewer'

/** Relay 上的帳號。 */
export interface RelayUser {
  id: string
  email: string
  name: string
  isAdmin: boolean
}

/** Relay 的基本資訊（不用登入）。 */
export interface RelayInfo {
  version: string
  protocol: number
  /** open：知道位址的人都能註冊；invite：要有邀請。 */
  registration: 'open' | 'invite'
  /** false = 還沒有任何帳號，第一個註冊的人會是管理員（不用邀請）。 */
  hasUsers: boolean
  /** 可以用 email 連結登入（Relay 設定了寄信）。 */
  magicLink?: boolean
}

/** 我能進的工作區。 */
export interface RelayRoom {
  id: string
  name: string
  role: Role
}

export interface RelayMember {
  userId: string
  email: string
  name: string
  role: Role
}

/** 個人存取 token（給 MCP 之類的工具）。token 本身只在建立時看得到。 */
export interface RelayToken {
  id: string
  kind: string
  label: string
  created: number
  lastUsed: number
}

export interface RelayInvite {
  kind: 'register' | 'workspace' | 'doc'
  /** 分享連結：分享的是哪一頁。 */
  docId: string | null
  docTitle: string | null
  roomId: string | null
  roomName: string | null
  role: Role | null
  invitedBy: string
}

export interface RegisterInput {
  email: string
  password: string
  name: string
  /** 邀請碼（只限邀請的 Relay 要有；工作區邀請會順便加入那個工作區）。 */
  invite?: string
}

/**
 * Relay API 的結果。錯誤不用丟例外：經過 Electron IPC 時例外的錯誤代碼會不見，UI 需要 code 判斷要做什麼
 * （例如 unauthorized → 重新登入、invite-required → 要邀請碼）。
 */
export type RelayResult<T> = { ok: true; data: T } | { ok: false; code: string; message: string }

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
export type { OpenTask } from './generated/OpenTask'
export type { CardPage } from './generated/CardPage'
export type { Version } from './generated/Version'
export type { VersionKind } from './generated/VersionKind'
export type { VersionMeta } from './generated/VersionMeta'
