// 連到 Relay 的傳輸層：WebSocket、重新連線、狀態。
// 訊息的格式和處理（state vector、差異、套用）都在 Rust core（sd-core::sync），這裡只負責搬運。
// 桌面版跑在 Electron main process（Node 內建的 WebSocket），Web 版跑在瀏覽器。
import type { Role, SyncConfig, SyncStatus } from '@share-doc/host-api'

/** Rust core 提供的同步函式（napi / wasm 各自包一層）。 */
export interface SyncEngine {
  hello(room: string, client: string): Uint8Array
  /** 緊接在 Hello 後面送的登入 token（協定 v2）。 */
  auth(token: string): Uint8Array
  manifest(): Uint8Array
  receive(data: Uint8Array): SyncReceived | Promise<SyncReceived>
  encodeUpdate(docId: string, update: Uint8Array): Uint8Array
  /** 游標、在線狀態（payload 的格式由 UI 決定，Relay 不解讀）。 */
  encodeAwareness(payload: Uint8Array): Uint8Array
}

export type SyncReceived =
  | { kind: 'welcome'; version: number }
  | { kind: 'error'; code: string; message: string }
  | { kind: 'awareness'; payload: Uint8Array }
  /** 自己在這個 room 的權限（連上時一次，之後改變時再送）。docs 是單篇層級的權限。 */
  | { kind: 'access'; role: string; docs: [string, string][] }
  | { kind: 'sync'; replies: Uint8Array[]; applied: { docId: string; update: Uint8Array }[] }

/** 瀏覽器和 Node 的 WebSocket 都符合的最小介面。 */
export interface SocketLike {
  binaryType: string
  readonly readyState: number
  send(data: Uint8Array): void
  close(code?: number, reason?: string): void
  onopen: ((ev: unknown) => void) | null
  onclose: ((ev: unknown) => void) | null
  onerror: ((ev: unknown) => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
}

export interface SyncClientOptions {
  config: SyncConfig
  engine: SyncEngine
  /** 客戶端名稱（伺服器記錄用）。 */
  client: string
  /** 這台 Relay 的登入 token；沒登入時是 null（會直接顯示「需要登入」，不連線）。 */
  token(): string | null
  /** 遠端的修改已經套用到本地正本，要轉給 UI。 */
  onApplied(docId: string, update: Uint8Array): void
  /** 其他連線送來的 awareness（游標、在線狀態），原樣轉給 UI。 */
  onAwareness?(payload: Uint8Array): void
  onStatus?(status: SyncStatus): void
  /** 測試時可以換掉。 */
  createSocket?: (url: string) => SocketLike
  /** 重新連線的等待時間（毫秒），依失敗次數遞增。 */
  backoff?: (attempt: number) => number
}

const OPEN = 1
/** 伺服器明確拒絕、重試也沒用的錯誤（auth：沒登入或登入失效；forbidden：不是成員）。 */
const FATAL = new Set(['version', 'room', 'hello', 'auth', 'forbidden'])

const ROLES = new Set<string>(['owner', 'editor', 'viewer'])

export const defaultBackoff = (attempt: number) => Math.min(500 * 2 ** attempt, 10_000)

async function toBytes(data: unknown): Promise<Uint8Array | null> {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (typeof Blob !== 'undefined' && data instanceof Blob) return new Uint8Array(await data.arrayBuffer())
  return null
}

export class SyncClient {
  private socket: SocketLike | null = null
  private status: SyncStatus = { state: 'off' }
  private attempt = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  private ready = false
  /** 訊息依序處理（receive 可能是 async）。 */
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly opts: SyncClientOptions) {}

  get current(): SyncStatus {
    return this.status
  }

  start() {
    this.stopped = false
    this.connect()
  }

  stop() {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    const s = this.socket
    this.socket = null
    this.ready = false
    if (s) {
      s.onopen = s.onclose = s.onerror = s.onmessage = null
      try {
        s.close(1000, 'stop')
      } catch {
        /* 已經關了 */
      }
    }
    this.setStatus({ state: 'off' })
  }

  /** 本地的修改：連線中就立刻送出；離線時不用排隊，下次連線的 Manifest 會補齊。 */
  pushLocal(docId: string, update: Uint8Array) {
    if (!this.ready || this.socket?.readyState !== OPEN) return
    this.socket.send(this.opts.engine.encodeUpdate(docId, update))
  }

  /** 游標、在線狀態：只在連線中送出，離線時直接丟掉（重新連線後 UI 會重送目前的狀態）。 */
  pushAwareness(payload: Uint8Array) {
    if (!this.ready || this.socket?.readyState !== OPEN) return
    this.socket.send(this.opts.engine.encodeAwareness(payload))
  }

  /** 上次收到的權限（斷線、重新連線時保留，避免 UI 在那一瞬間變成可以編輯）。 */
  private access(): Pick<SyncStatus, 'role' | 'guest' | 'docs' | 'accessRev'> {
    const { role, guest, docs, accessRev } = this.status
    return { role, guest, docs, accessRev }
  }

  private setStatus(s: SyncStatus) {
    if (s.state === this.status.state && s.message === this.status.message && s.role === this.status.role && s.code === this.status.code && s.guest === this.status.guest && s.accessRev === this.status.accessRev) return
    this.status = s
    this.opts.onStatus?.(s)
  }

  private connect() {
    if (this.stopped) return
    const token = this.opts.token()
    if (!token) {
      this.setStatus({ state: 'error', code: 'auth', message: '需要登入這台 Relay' })
      return
    }
    this.setStatus({ ...this.access(), state: 'connecting' })
    let socket: SocketLike
    try {
      socket = this.opts.createSocket ? this.opts.createSocket(this.opts.config.url) : (new WebSocket(this.opts.config.url) as unknown as SocketLike)
    } catch (e) {
      this.setStatus({ state: 'error', message: e instanceof Error ? e.message : String(e) })
      return
    }
    socket.binaryType = 'arraybuffer'
    this.socket = socket
    this.ready = false
    socket.onopen = () => {
      socket.send(this.opts.engine.hello(this.opts.config.room, this.opts.client))
      socket.send(this.opts.engine.auth(token))
    }
    socket.onmessage = (ev) => {
      this.queue = this.queue.then(() => this.handle(socket, ev.data)).catch((e) => console.error('[sync] 處理訊息失敗', e))
    }
    socket.onerror = () => {
      /* 會接著觸發 onclose */
    }
    socket.onclose = () => {
      if (this.socket !== socket) return
      this.socket = null
      this.ready = false
      if (this.stopped || this.status.state === 'error') return
      this.setStatus({ ...this.access(), state: 'offline' })
      const wait = (this.opts.backoff ?? defaultBackoff)(this.attempt++)
      this.timer = setTimeout(() => this.connect(), wait)
    }
  }

  private async handle(socket: SocketLike, data: unknown) {
    if (this.socket !== socket) return
    const bytes = await toBytes(data)
    if (!bytes) return
    const r = await this.opts.engine.receive(bytes)
    if (this.socket !== socket) return
    switch (r.kind) {
      case 'welcome':
        this.ready = true
        this.attempt = 0
        socket.send(this.opts.engine.manifest())
        this.setStatus({ ...this.access(), state: 'online' })
        break
      case 'access': {
        const docs: Record<string, Role> = {}
        for (const [id, role] of r.docs) if (ROLES.has(role)) docs[id] = role as Role
        const role = ROLES.has(r.role) ? (r.role as Role) : undefined
        // 一定送出（不比對）：訪客的頁面標題改了也會收到同樣的 Access，UI 靠 accessRev 知道要重新抓清單
        this.status = { state: this.status.state, role, guest: !role, docs, accessRev: (this.status.accessRev ?? 0) + 1 }
        this.opts.onStatus?.(this.status)
        break
      }
      case 'error':
        if (FATAL.has(r.code)) {
          this.setStatus({ state: 'error', code: r.code, message: r.message })
          socket.close(1000, r.code)
        } else console.warn(`[sync] 伺服器回報：${r.code} ${r.message}`)
        break
      case 'sync':
        for (const reply of r.replies) socket.send(reply)
        for (const a of r.applied) this.opts.onApplied(a.docId, a.update)
        break
      case 'awareness':
        this.opts.onAwareness?.(r.payload)
        break
    }
  }
}
export * from './blobs'
export * from './accounts'
