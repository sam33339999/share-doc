import type { AiConnectionInfo, AiRequest, AiResponse, AiSlot } from './ai'
import type { Backlink } from './generated/Backlink'
import type { FormulaCheck } from './generated/FormulaCheck'
import type { GifInfo } from './generated/GifInfo'
import type { GifThumbsMeta } from './generated/GifThumbsMeta'
import type { CardPage } from './generated/CardPage'
import type { OpenTask } from './generated/OpenTask'
import type { SearchHit } from './generated/SearchHit'
import type { Version } from './generated/Version'
import type { VersionMeta } from './generated/VersionMeta'
import type { ViewResult } from './generated/ViewResult'
import type {
  Blob, BlobGcReport, BlobRef, BlobStatus, E2eeAccountStatus, RelaySharedNode, GitHubConfig, GitHubPushResult, GitHubSettings, Platform, RegisterInput, RelayResult, RelayUser, SyncConfig, SyncStatus, WorkspaceInfo,
} from './types'

/**
 * UI 與平台之間唯一的介面。UI 套件只能依賴這個介面，
 * 不能直接 import Electron、wasm 或 Capacitor。
 *
 * 實作：host-electron（preload + napi）、host-wasm（wasm + IndexedDB）。
 */
export interface Host {
  readonly platform: Platform

  // ── 視窗和網址（見 route.ts） ──
  /** 在新視窗（Web 版是新分頁）打開某個路由，例如 `#/<工作區>/<頁面>`。 */
  openWindow(hash: string): Promise<void>
  /**
   * 平台要求這個視窗換到某個路由（桌面版：外部的 `share-doc://` 連結、別的視窗換了工作區）。
   * Web 版的網址就在瀏覽器上，不需要。回傳取消訂閱。
   */
  onNavigate?(cb: (hash: string) => void): () => void

  /**
   * 把這個視窗畫面上的一塊擷取成 PNG（座標是視窗內容的 CSS px）。只有桌面版有：閱讀器的「標示並截圖」用它
   * （EPUB 在沙盒 iframe 裡，網頁自己沒辦法把它畫成圖片）。
   */
  capturePage?(rect: { x: number; y: number; width: number; height: number }): Promise<Uint8Array>

  // ── Workspace ──
  listWorkspaces(): Promise<WorkspaceInfo[]>
  createWorkspace(name: string): Promise<WorkspaceInfo>
  renameWorkspace(id: string, name: string): Promise<void>
  /** 打開某個 workspace；之後的文件操作都作用在它上面。 */
  openWorkspace(id: string): Promise<void>
  /** 擁有者：下載 Relay 上整個工作區的備份（內容、圖片、成員、E2EE 的金鑰資訊；`sd-relay restore` 或「搬到另一台 Relay」用得到）。 */
  relayBackup(): Promise<RelayResult<{ fileName: string; data: Uint8Array }>>
  /**
   * 擁有者：把目前的工作區搬到另一台 Relay（要先登入那台），成功後同步改到新的 Relay。
   * `room` 沒給就用原本的 ID。新的 Relay 上沒有帳號的成員和訪客不會帶過去（回傳他們的 email）。
   */
  relayMove(url: string, room?: string): Promise<RelayResult<{ room: string; skipped: string[] }>>
  /** 刪掉這台裝置上的某個 workspace（不能是目前打開的；Relay 上的不受影響）。 */
  deleteWorkspace(id: string): Promise<void>
  /**
   * 退出目前的工作區：成員從 Relay 的成員裡移除自己，訪客拿掉分享給自己的頁面，然後停止同步。
   * 本機的副本留著（要刪用 deleteWorkspace）。唯一的擁有者不能退出（`last-owner`）。
   */
  leaveWorkspace(): Promise<RelayResult<null>>

  // ── 文件（CRDT） ──
  /** 文件的完整狀態（Yjs update v1）。不存在的文件回傳空狀態。 */
  openDoc(docId: string): Promise<Uint8Array>
  /** 把 UI 產生的 update 交給正本（Rust）。 */
  pushUpdate(docId: string, update: Uint8Array): Promise<void>
  /** 訂閱來自其他來源（之後的同步、匯入）的 update。 */
  onUpdate(docId: string, cb: (update: Uint8Array) => void): () => void

  // ── Blob ──
  putBlob(data: Uint8Array, mime: string): Promise<BlobRef>
  getBlob(id: string): Promise<Blob | null>
  /** 每個 blob 的同步狀態（見 BlobStatus）。只看本機和已知的 Relay 狀態，不會下載。 */
  blobStatus(ids: string[]): Promise<Record<string, BlobStatus>>
  /**
   * 清掉本機沒人用的 blob：沒有任何筆記、資料列（包括垃圾桶裡的）引用的，先記下來，連續 graceMs（預設 30 天）都沒人用才刪。
   * Host 打開 workspace 後會自己定期執行（BLOB_GC_INTERVAL_MS），通常不用呼叫；now、graceMs 是給測試用的。
   */
  collectUnusedBlobs(opts?: { now?: number; graceMs?: number }): Promise<BlobGcReport>

  // ── Database（計算在 Rust 端） ──
  /** 執行檢視：篩選、排序、分組，以及 relation / rollup / formula 的計算結果。呼叫前要先把 update 都送出去（DocRegistry.flush）。 */
  queryView(dbId: string, viewId: string): Promise<ViewResult>
  /** 檢查 formula 語法和引用的欄位。 */
  checkFormula(dbId: string, expression: string): Promise<FormulaCheck>

  // ── 媒體（GIF 時間軸，解碼在 Rust 端） ──
  gifInfo(blobId: string): Promise<GifInfo>
  /** 第 index 格的完整畫面（RGBA，width × height × 4）。 */
  gifFrame(blobId: string, index: number): Promise<Uint8Array>
  /** 依時間平均挑最多 max 格，縮成指定高度，橫向拼成一張 RGBA sprite。 */
  gifThumbnails(blobId: string, max: number, height: number): Promise<{ meta: GifThumbsMeta; data: Uint8Array }>

  // ── 搜尋 ──
  /** 全文搜尋（n-gram 索引在 Rust 端）。垃圾桶裡的項目不會出現。 */
  search(query: string, limit?: number): Promise<SearchHit[]>
  /**
   * 反向連結：正文裡有 `[[title]]` 的筆記和資料列（標題不分大小寫）。垃圾桶裡的不算，依標題排序。
   * 同名的筆記有好幾篇時，連結實際指向哪一篇由 UI 判斷（findByTitle）。
   */
  backlinks(title: string): Promise<Backlink[]>
  /**
   * 所有筆記和資料列正文裡沒完成的待辦（`- [ ]`，「我的任務」用）。垃圾桶裡的不算；依頁面標題排序，同一頁照正文的順序。
   * 規則見 crates/core/src/tasks.rs。`limit` 預設 500。
   */
  openTasks(limit?: number): Promise<OpenTask[]>
  /**
   * 正文裡可能有複習卡片（`問題 :: 答案`、`{{挖空}}`、書的摘錄）的筆記和資料列，連同正文（「複習」頁用）。
   * 只是初步篩選，卡片由 `@share-doc/model` 的 parseCards 解析。垃圾桶裡的不算；依標題排序。`limit` 預設 2000。
   */
  cardPages(limit?: number): Promise<CardPage[]>

  // ── 版本歷史（筆記和資料列的正文；每台裝置各自保存、不同步，見 docs/architecture.md 4.4） ──
  /** 某份文件的版本，新的在前（不含內容）。 */
  listVersions(docId: string): Promise<VersionMeta[]>
  /** 版本的內容；找不到時是 null。 */
  getVersion(id: string): Promise<Version | null>
  /**
   * 把目前的正文存成一個版本：`manual` 是使用者存的（可以命名，不會被自動清掉）；
   * `restore` 是還原別的版本之前先存（跟最新的版本一樣就不存）。沒有存時回傳 null。呼叫前要先 DocRegistry.flush。
   */
  saveVersion(docId: string, kind: 'manual' | 'restore', name?: string): Promise<VersionMeta | null>
  /** 改名（null 或空字串 = 拿掉名字）。取了名字的版本不會被自動清掉。 */
  renameVersion(id: string, name: string | null): Promise<void>
  deleteVersion(id: string): Promise<void>

  // ── 同步（Relay） ──
  /** 目前 workspace 的同步設定；沒有設定時是 null。 */
  getSyncConfig(): Promise<SyncConfig | null>
  /** 設定（或用 null 關閉）目前 workspace 的同步，會立刻連線或斷線。設定會記住，下次打開這個 workspace 時自動連線。 */
  setSyncConfig(config: SyncConfig | null): Promise<void>
  /** 訂閱同步狀態；訂閱時會先收到一次目前的狀態。 */
  onSyncStatus(cb: (status: SyncStatus) => void): () => void
  /**
   * 送出 awareness（游標、誰在看哪篇；格式見 presence.ts），Relay 轉播給同一個 room 的其他裝置。
   * 沒有連線時直接丟掉，不會排隊：重新連線後 UI 會重送目前的狀態。
   */
  sendAwareness(payload: Uint8Array): void
  /** 其他裝置送來的 awareness。 */
  onAwareness(cb: (payload: Uint8Array) => void): () => void

  // ── Relay 的帳號（登入 token 只放在 Host 端，UI 拿不到；每台 Relay 各自登入） ──
  /** 這台 Relay（同步設定的 ws:// 位址）目前登入的帳號；沒登入或登入失效時是 null。 */
  relayAccount(url: string): Promise<RelayUser | null>
  /** 登入並記住 token。目前工作區同步到這台 Relay 時會重新連線。 */
  relayLogin(url: string, email: string, password: string): Promise<RelayResult<RelayUser>>
  /** 註冊並登入。 */
  relayRegister(url: string, input: RegisterInput): Promise<RelayResult<RelayUser>>
  /** 用 email 連結登入：請 Relay 寄信，回傳之後詢問用的 ID。 */
  relayMagicLink(url: string, email: string): Promise<RelayResult<string>>
  /** 按了信裡的連結沒？按了就登入（token 留在 Host），回傳帳號；還沒就是 null。 */
  relayMagicPoll(url: string, id: string): Promise<RelayResult<RelayUser | null>>
  /** 登出（Relay 上的 token 也會失效）。 */
  relayLogout(url: string): Promise<void>
  /** 帶登入 token 呼叫 Relay 的 API（`/api/...`，JSON）。 */
  relayCall<T>(url: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<RelayResult<T>>
  /** 訪客：目前的工作區分享給自己的頁面（`/api/rooms/{room}/shared`；端對端加密的工作區在這裡解開標題）。 */
  relaySharedNodes(): Promise<RelayResult<RelaySharedNode[]>>

  // ── 端對端加密（E2EE；私鑰只放在 Host 端，UI 拿不到） ──
  /** 這台 Relay 上自己的帳號金鑰設定好了沒、這台裝置有沒有。 */
  e2eeStatus(url: string): Promise<RelayResult<E2eeAccountStatus>>
  /** 設定（或重設）帳號金鑰，回傳 24 字的恢復碼（只有這一次看得到）。 */
  e2eeSetup(url: string): Promise<RelayResult<{ recoveryCode: string; fingerprint: string }>>
  /** 新裝置：用恢復碼還原帳號金鑰。 */
  e2eeRestore(url: string, code: string): Promise<RelayResult<null>>
  /** 把目前的工作區轉成端對端加密（擁有者；單向，轉了不能回來）。 */
  e2eeEnable(): Promise<RelayResult<null>>
  /**
   * 端對端加密的工作區開了分享連結之後（擁有者）：給連結一把金鑰，回傳要加在網址 `#k=` 後面的字串。
   * 拿到連結的人不用等成員上線就能拿到那一頁的金鑰。
   */
  e2eeLinkKey(docId: string): Promise<RelayResult<string>>
  /** 接受了帶金鑰的分享連結（網址 `#k=` 後面的連結金鑰）：記下來，同步到那個工作區時用它拿金鑰。 */
  e2eeAddLink(url: string, room: string, code: string, key: string): Promise<void>
  /** 新裝置（沒有恢復碼）：要求已經解鎖的裝置核准，回傳請求 ID 和要在兩邊比對的 6 位數驗證碼。 */
  e2eeRequestDevice(url: string): Promise<RelayResult<{ id: string; code: string }>>
  /** 新裝置：核准了沒（核准了就存好金鑰、重新連線，回傳 true）。 */
  e2eeCheckDevice(url: string, id: string): Promise<RelayResult<boolean>>
  /** 已經解鎖的裝置：等著核准的新裝置和驗證碼。 */
  e2eeDeviceRequests(url: string): Promise<RelayResult<{ id: string; code: string; created: number }[]>>
  e2eeApproveDevice(url: string, id: string): Promise<RelayResult<null>>
  e2eeRejectDevice(url: string, id: string): Promise<RelayResult<null>>
  /** 給個人存取 token（MCP）一把金鑰，回傳私鑰（MCP 的 SHARE_DOC_KEY）。 */
  e2eeTokenKey(url: string, tokenId: string): Promise<RelayResult<string>>

  // ── 鏡像資料夾（只有桌面版） ──
  /** 目前工作區的鏡像資料夾；沒有開啟（或 Web 版）時是 null。 */
  getMirror(): Promise<string | null>
  /**
   * 開啟或關閉鏡像資料夾：持續把工作區寫成唯讀的 Markdown 資料夾（格式跟匯出一樣）。
   * 開啟時由 Host 讓使用者選資料夾（必須是空的，或之前用過的鏡像資料夾）；取消時回傳 null。
   * 關閉時不會刪掉已經寫出的檔案。Web 版不支援（會丟出錯誤）。
   */
  setMirror(enable: boolean): Promise<string | null>

  // ── GitHub（單向匯出、手動匯入；推上去的是明文） ──
  /** 目前工作區的 GitHub 設定；沒有設定時是 null。 */
  getGitHubConfig(): Promise<GitHubConfig | null>
  /** 設定（或用 null 移除）目前工作區的 GitHub repo 和 token。token 存在 Host 端（桌面版用系統鑰匙圈加密）。 */
  setGitHubConfig(settings: GitHubSettings | null): Promise<void>
  /** 把目前工作區匯出成一個 commit 推上去（內容沒變就不會有新的 commit）。 */
  pushToGitHub(): Promise<GitHubPushResult>
  /** 下載 GitHub 上某個分支，匯入成新的工作區並打開它。公開的 repo 不用 token。 */
  importFromGitHub(input: { repo: string; branch?: string; token?: string }): Promise<{ workspace: WorkspaceInfo; report: ImportReport }>

  // ── AI 連線（API key 只放在 Host 端，UI 拿不到；見 ai.ts） ──
  /** 這一組儲存的連線（授權的來源、有沒有 key）；沒有儲存時是 null。 */
  aiConnection(slot: AiSlot): Promise<AiConnectionInfo | null>
  /**
   * 儲存連線：授權 `baseUrl` 的來源，`key` 有值就換成新的；沒給時同一個來源保留原本的 key，換了來源就不帶 key（見 ai.ts）。
   * 桌面版用系統鑰匙圈加密，Web 版加密後放 IndexedDB。
   */
  aiSaveConnection(slot: AiSlot, baseUrl: string, key: string | null): Promise<AiConnectionInfo>
  /** 刪掉這一組的連線和 key。 */
  aiForget(slot: AiSlot): Promise<void>
  /** 送出請求：只能送到儲存的來源，Host 把 key 放進標頭。連不上、沒授權時 status 是 0（不會丟出錯誤）。 */
  aiRequest(req: AiRequest): Promise<AiResponse>
  /**
   * 跟 aiRequest 一樣，但回應一邊收一邊交給 `onChunk`（原始文字；生成模型的串流回答用）。`signal` 中止時停止接收。
   * 2xx 時回傳的 `body` 是空的；其他狀態碼、連不上、中止時不會（再）呼叫 onChunk，`body` 是錯誤訊息（見 performAiStream）。
   */
  aiStream(req: AiRequest, onChunk: (text: string) => void, signal?: AbortSignal): Promise<AiResponse>

  // ── 匯出、匯入 ──
  /** 目前 workspace 的所有匯出檔案（含 assets）。 */
  exportFiles(): Promise<ExportedFile[]>
  /** 匯出並存檔：桌面版選資料夾，Web 版下載 zip。使用者取消時回傳 null。 */
  exportWorkspace(): Promise<{ location: string; files: number } | null>
  /**
   * 匯入成一個新的 workspace，並打開它。沒有給 input 時由 Host 讓使用者挑選
   * （桌面版選資料夾，Web 版選 zip）；取消時回傳 null。
   */
  importWorkspace(input?: { name: string; files: ExportedFile[] }): Promise<{ workspace: WorkspaceInfo; report: ImportReport } | null>
}

export interface ExportedFile {
  path: string
  data: Uint8Array
}

export interface ImportReport {
  notes: number
  databases: number
  rows: number
  blobs: number
  warnings: string[]
}

/** 沒人用的 blob 要連續多久沒人用才刪（跟 crates/core/src/gc.rs 的 BLOB_GRACE_MS 一樣）。 */
export const BLOB_GRACE_MS = 30 * 24 * 60 * 60 * 1000
/** Host 多久清一次沒人用的 blob（打開 workspace 一分鐘後先清一次）。 */
export const BLOB_GC_INTERVAL_MS = 6 * 60 * 60 * 1000

/** 搜尋索引有變的話多久存一次（另外在換工作區、關閉時也會存）。 */
export const SEARCH_SAVE_INTERVAL_MS = 60 * 1000
export const BLOB_GC_FIRST_DELAY_MS = 60 * 1000

/**
 * 決定這次要怎麼處理每個 blob（Web 版用；桌面版和 Relay 在 Rust 的 Workspace::gc_blobs，規則相同）：
 * - 有人用：清掉「沒人用」的記錄（unmark）
 * - 沒人用、還沒有記錄：記下現在（mark）
 * - 沒人用、記錄超過寬限期：刪掉（remove）
 * 記錄裡有、但 blob 已經不在的，也清掉記錄（unmark）。
 */
export function planBlobGc(all: Iterable<string>, referenced: Set<string>, since: Map<string, number>, now: number, graceMs: number) {
  const plan = { mark: [] as string[], unmark: [] as string[], remove: [] as string[], used: 0, pending: 0 }
  const present = new Set<string>()
  for (const id of all) {
    present.add(id)
    const t = since.get(id)
    if (referenced.has(id)) {
      plan.used++
      if (t !== undefined) plan.unmark.push(id)
    } else if (t === undefined) {
      plan.mark.push(id)
      plan.pending++
    } else if (now - t >= graceMs) plan.remove.push(id)
    else plan.pending++
  }
  for (const id of since.keys()) if (!present.has(id)) plan.unmark.push(id)
  return plan
}

/** 依「本機有沒有」「有沒有開同步」「Relay 上有沒有」決定 BlobStatus（各個 Host 共用）。 */
export function blobStatusOf(local: boolean, syncing: boolean, remote: boolean): BlobStatus {
  if (!syncing) return local ? 'local' : 'missing'
  if (local) return remote ? 'synced' : 'pending'
  return remote ? 'remote' : 'missing'
}

/** 檢查同步設定；不合法時丟出錯誤（訊息給使用者看）。 */
export function validateSyncConfig(c: SyncConfig): SyncConfig {
  const url = c.url.trim()
  const room = c.room.trim()
  if (!/^wss?:\/\/[^\s/]+/i.test(url)) throw new Error('Relay 位址要以 ws:// 或 wss:// 開頭')
  if (!/^[A-Za-z0-9_:-]{1,128}$/.test(room)) throw new Error('Room ID 只能有英數字、-、_、:，最多 128 個字')
  return { url, room }
}

/** 「現在」與時區偏移（分鐘，東八區是 480），給 Rust 端計算 now() / today()。 */
export function clockNow() {
  return { nowMs: Date.now(), tzOffsetMin: -new Date().getTimezoneOffset() }
}

/**
 * Relay 的 HTTP 位址（登入 token 依這個分開存）：ws://host:8787/sync → http://host:8787。
 * 路徑前綴（反向代理在子路徑下）會保留。
 */
export function relayOrigin(url: string): string {
  const u = new URL(url.trim())
  u.protocol = u.protocol === 'wss:' || u.protocol === 'https:' ? 'https:' : 'http:'
  const path = u.pathname.replace(/\/sync\/?$/, '').replace(/\/+$/, '')
  return `${u.protocol}//${u.host}${path}`
}
