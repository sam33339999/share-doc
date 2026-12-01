// 連到 Relay 的傳輸層：WebSocket、重新連線、狀態。
// 訊息的格式和處理（state vector、差異、套用、E2EE 的加解密）都在 Rust core（sd-core::engine），這裡只負責搬運。
// 桌面版跑在 Electron main process（Node 內建的 WebSocket），Web 版跑在瀏覽器。
//
// 協定 v3：Welcome、Access 之後伺服器送 Mode。generation = 0 是明文工作區（送 manifest，跟 v2 一樣）；
// 其他是 E2EE 工作區：Host 拿到金鑰（opts.e2ee）後送 Pull。舊的 Relay（v2）沒有 Mode，收到 Welcome 就送 manifest。
import type { Role, SyncConfig, SyncStatus } from '@share-doc/host-api'
import { SyncError } from './errors'

/** Rust core 提供的同步函式（napi / wasm 各自包一層）。 */
export interface SyncEngine {
  hello(room: string, client: string): Uint8Array
  /** 緊接在 Hello 後面送的登入 token（協定 v2）。 */
  auth(token: string): Uint8Array
  manifest(): Uint8Array
  receive(data: Uint8Array): SyncReceived | Promise<SyncReceived>
  /**
   * 本地修改要送出的訊息。E2EE 還不能送（還沒 Pull 完、只能檢視）時回傳 null；
   * 離線時也要呼叫（E2EE 用它記住哪些文件有沒送出的修改）。
   */
  encodeUpdate(docId: string, update: Uint8Array): Uint8Array | null
  /** 游標、在線狀態（payload 的格式由 UI 決定；E2EE 時文件 ID 之後的部分會加密）。 */
  encodeAwareness(payload: Uint8Array): Uint8Array
  /** 斷線（E2EE：下次連上重新 Pull）。 */
  disconnected?(): void
}

export type SyncReceived =
  | { kind: 'welcome'; version: number }
  | { kind: 'error'; code: string; message: string }
  | { kind: 'awareness'; payload: Uint8Array }
  /** 自己在這個 room 的權限（連上時一次，之後改變時再送）。docs 是單篇層級的權限。 */
  | { kind: 'access'; role: string; docs: [string, string][] }
  /** 工作區的模式（協定 v3）：0 = 明文，其他 = E2EE 的金鑰世代。 */
  | { kind: 'mode'; generation: number }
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
  /**
   * E2EE 的工作區（Mode 的 generation > 0）：拿金鑰、開始 E2EE 的 session，回傳要送出的 Pull。
   * 丟出 {@link SyncError} 時連線結束並顯示它的 code（例如還沒設定金鑰）；沒有提供就當成不支援。
   */
  e2ee?: (generation: number) => Promise<Uint8Array>
  /** 收到訊息或送出本地修改之後（E2EE 的同步狀態可能變了，Host 據此存檔）。 */
  onActivity?(): void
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

  /** 本地的修改：連線中就立刻送出；離線時不用排隊，下次連線的 Manifest / Pull 會補齊。 */
  pushLocal(docId: string, update: Uint8Array) {
    // 離線時也要交給 engine：E2EE 靠它記住哪些文件有沒送出的修改
    const msg = this.opts.engine.encodeUpdate(docId, update)
    this.opts.onActivity?.()
    if (!msg || !this.ready || this.socket?.readyState !== OPEN) return
    this.socket.send(msg)
  }

  /** 游標、在線狀態：只在連線中送出，離線時直接丟掉（重新連線後 UI 會重送目前的狀態）。 */
  pushAwareness(payload: Uint8Array) {
    if (!this.ready || this.socket?.readyState !== OPEN) return
    this.socket.send(this.opts.engine.encodeAwareness(payload))
  }

  /** 上次收到的權限（斷線、重新連線時保留，避免 UI 在那一瞬間變成可以編輯）。 */
  private access(): Pick<SyncStatus, 'role' | 'guest' | 'docs' | 'accessRev' | 'e2ee'> {
    const { role, guest, docs, accessRev, e2ee } = this.status
    return { role, guest, docs, accessRev, e2ee }
  }

  private setStatus(s: SyncStatus) {
    if (s.state === this.status.state && s.message === this.status.message && s.role === this.status.role && s.code === this.status.code && s.guest === this.status.guest && s.accessRev === this.status.accessRev && s.e2ee === this.status.e2ee) return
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
      this.opts.engine.disconnected?.()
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
        this.attempt = 0
        // v3 的 Relay 接著會送 Mode，等它決定明文還是 E2EE；舊的 Relay 沒有 Mode
        if (r.version < 3) this.startPlain(socket)
        break
      case 'mode':
        if (r.generation === 0) this.startPlain(socket)
        else await this.startE2ee(socket, r.generation)
        break
      case 'access': {
        const docs: Record<string, Role> = {}
        for (const [id, role] of r.docs) if (ROLES.has(role)) docs[id] = role as Role
        const role = ROLES.has(r.role) ? (r.role as Role) : undefined
        // 一定送出（不比對）：訪客的頁面標題改了也會收到同樣的 Access，UI 靠 accessRev 知道要重新抓清單
        this.status = { state: this.status.state, role, guest: !role, docs, accessRev: (this.status.accessRev ?? 0) + 1, e2ee: this.status.e2ee }
        this.opts.onStatus?.(this.status)
        break
      }
      case 'error':
        if (FATAL.has(r.code)) {
          this.setStatus({ state: 'error', code: r.code, message: r.message })
          socket.close(1000, r.code)
        } else if (r.code === 'stale-key') {
          // 金鑰剛換了一代（通常 Relay 會先斷線）：重新連線拿新的金鑰
          socket.close(1000, r.code)
        } else console.warn(`[sync] 伺服器回報：${r.code} ${r.message}`)
        break
      case 'sync':
        for (const reply of r.replies) socket.send(reply)
        for (const a of r.applied) this.opts.onApplied(a.docId, a.update)
        this.opts.onActivity?.()
        break
      case 'awareness':
        this.opts.onAwareness?.(r.payload)
        break
    }
  }

  private startPlain(socket: SocketLike) {
    this.ready = true
    socket.send(this.opts.engine.manifest())
    this.setStatus({ ...this.access(), e2ee: undefined, state: 'online' })
  }

  private async startE2ee(socket: SocketLike, generation: number) {
    let pull: Uint8Array
    try {
      if (!this.opts.e2ee) throw new SyncError('e2ee-unsupported', '這個工作區開啟了端對端加密，這個版本不支援')
      pull = await this.opts.e2ee(generation)
    } catch (e) {
      if (this.socket !== socket) return
      const code = e instanceof SyncError ? e.code : 'e2ee'
      this.setStatus({ ...this.access(), state: 'error', code, message: e instanceof Error ? e.message : String(e) })
      socket.close(1000, code)
      return
    }
    if (this.socket !== socket) return
    this.ready = true
    socket.send(pull)
    this.setStatus({ ...this.access(), e2ee: generation, state: 'online' })
  }
}
export * from './blobs'
export * from './accounts'
export * from './errors'
export * from './e2ee'
export * from './move'
