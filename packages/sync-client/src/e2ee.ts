// 端對端加密（E2EE）的金鑰管理和工作區轉換（設計見 docs/architecture.md 第 6 節）。桌面版（main process）和 Web 版共用。
//
// - 帳號金鑰：第一次設定時在這裡產生，公鑰和「用恢復碼加密的私鑰備份」上傳到 Relay，私鑰存在 Host 的機密儲存
//   （桌面版：系統鑰匙圈加密；Web 版：WebCrypto 不可匯出的金鑰加密後放 IndexedDB）。換裝置時用恢復碼從備份還原。
// - 工作區金鑰：Relay 上用每位成員的公鑰各包一份；連上 E2EE 的工作區時拿下來交給 Rust 的 SyncEngine。
// - 連上之後順便：把金鑰補包給還沒拿到的成員（任何成員都可以做）；擁有者看到 rotate（有人被移除）就換一代。
// - 轉換：把整個工作區加密後上傳到 Relay 的暫存區，最後一次換上（單向，轉了不能回來）。
//
// 金鑰在 JS 裡都是 base64 字串；加解密都在 Rust（napi / wasm）。
import { relayOrigin, type E2eeAccountStatus, type RelaySharedNode, type SyncConfig } from '@share-doc/host-api'
import type { RelayAccounts } from './accounts'
import { SyncError } from './errors'

/** Rust 的 SyncEngine 跟 E2EE 有關的部分（napi / wasm 各自包一層），作用在目前的工作區。 */
export interface E2eeEngine {
  /** 回傳目前的世代；還沒拿到金鑰時丟出含 "e2ee-no-key" 的錯誤。 */
  start(room: string, me: string, account: string, state: Uint8Array, keys: string): number
  stop(): void
  pull(): Uint8Array
  takeState(): Uint8Array | null
  generations(): number[]
  workspaceKey(generation: number): string | null
  blobRelayId(plainId: string): string
  sealBlob(plainId: string, data: Uint8Array): Uint8Array
  openBlob(plainId: string, sealed: Uint8Array): Uint8Array
  /** 重新拿到金鑰資訊，回傳新的訪客金鑰數。 */
  refreshKeys(keys: string): number
  /** 權限索引 `{hash, entries}` 的 JSON（成員）。 */
  index(): string
  /** 依本地的檔案樹把金鑰包給訪客，回傳 `[{userId, public, items}]` 的 JSON。 */
  guestWraps(guests: string): string
  /** 解開權限索引裡的標題，回傳 `{title, order}` 的 JSON。 */
  openMeta(doc: string, meta: string): string
}

export interface NewAccount {
  secret: string
  public: string
  recoveryCode: string
  backup: string
  fingerprint: string
}

/** 不需要工作區的金鑰函式（Rust）。 */
export interface E2eeCrypto {
  newAccount(): NewAccount
  restoreAccount(backup: string, code: string): [secret: string, pub: string]
  publicOf(secret: string): string
  fingerprint(pub: string): string
  newWorkspaceKey(): string
  wrapKey(pub: string, key: string): string
  sealSnapshot(room: string, me: string, account: string, workspaceKey: string, doc: string, state: Uint8Array): Uint8Array
  blobRelayIdWith(workspaceKey: string, plainId: string): string
  sealBlobDataWith(workspaceKey: string, plainId: string, data: Uint8Array): Uint8Array
}

/** 帳號私鑰的儲存（依 Relay 和使用者分開）。Web 版要用 WebCrypto 解密，所以可以是 async。 */
export interface AccountKeyStore {
  get(key: string): string | null | Promise<string | null>
  set(key: string, value: string | null): void | Promise<void>
}

export const accountKeyName = (origin: string, userId: string) => `e2ee-account:${origin}:${userId}`

interface MyKeys {
  keys: { public: string; label: string; current: boolean }[]
  backup: string | null
}

export interface RoomKeys {
  generation: number
  rotate: boolean
  guest?: { public: string; item: string; wrapped: string }[]
  mine: { generation: number; public: string; wrapped: string }[]
  holders: { userId: string; name: string; email: string; role: string; public: string; label: string; wrapped: boolean }[]
  signers: { userId: string; public: string }[]
}

interface Wrap {
  userId: string
  public: string
  wrapped: string
}

/** 轉換時要上傳的內容（Host 提供）。 */
export interface ConvertSource {
  docs(): string[] | Promise<string[]>
  loadDoc(id: string): Uint8Array | Promise<Uint8Array>
  /** 本地的 blob（只轉還有人用的）。 */
  blobs(): string[] | Promise<string[]>
  getBlob(id: string): { mime: string; data: Uint8Array } | null | Promise<{ mime: string; data: Uint8Array } | null>
}

export interface ConvertProgress {
  done: number
  total: number
}

/** blob 加密前先把 mime 包進去：`u16 長度 | mime（UTF-8）| 內容`（Relay 上的密文看不出檔案類型）。 */
export function frameBlob(mime: string, data: Uint8Array): Uint8Array {
  const m = new TextEncoder().encode(mime.slice(0, 200))
  const out = new Uint8Array(2 + m.length + data.length)
  out[0] = m.length >> 8
  out[1] = m.length & 0xff
  out.set(m, 2)
  out.set(data, 2 + m.length)
  return out
}

export function unframeBlob(framed: Uint8Array): { mime: string; data: Uint8Array } {
  const n = (framed[0]! << 8) | framed[1]!
  return { mime: new TextDecoder().decode(framed.subarray(2, 2 + n)) || 'application/octet-stream', data: framed.subarray(2 + n) }
}

function fail<T>(r: { ok: true; data: T } | { ok: false; code: string; message: string }): T {
  if (!r.ok) throw new SyncError(r.code, r.message)
  return r.data
}

export class E2eeAccounts {
  constructor(
    private readonly accounts: RelayAccounts,
    private readonly crypto: E2eeCrypto,
    private readonly store: AccountKeyStore,
  ) {}

  private async me(url: string) {
    const user = await this.accounts.account(url)
    if (!user) throw new SyncError('auth', '需要登入這台 Relay')
    return user
  }

  private async myKeys(url: string): Promise<MyKeys> {
    return fail(await this.accounts.call<MyKeys>(url, 'GET', '/api/keys'))
  }

  /** 這台裝置上的帳號私鑰（要是 Relay 上目前的那一把）。 */
  async secret(url: string): Promise<{ userId: string; secret: string } | null> {
    const user = await this.me(url)
    const secret = await this.store.get(accountKeyName(relayOrigin(url), user.id))
    return secret ? { userId: user.id, secret } : null
  }

  async status(url: string): Promise<E2eeAccountStatus> {
    const user = await this.me(url)
    const mine = await this.myKeys(url)
    const current = mine.keys.find((k) => k.label === 'account' && k.current)
    const secret = await this.store.get(accountKeyName(relayOrigin(url), user.id))
    const unlocked = !!current && !!secret && this.crypto.publicOf(secret) === current.public
    return { configured: !!current, unlocked, fingerprint: current ? this.crypto.fingerprint(current.public) : undefined }
  }

  /**
   * 設定帳號金鑰（第一次，或忘了恢復碼要重設）。回傳恢復碼：只有這一次看得到，請使用者抄下來。
   * 重設的話，已經加入的 E2EE 工作區要等其他成員上線，把金鑰重新包給新的公鑰。
   */
  async setup(url: string): Promise<{ recoveryCode: string; fingerprint: string }> {
    const user = await this.me(url)
    const acc = this.crypto.newAccount()
    fail(await this.accounts.call(url, 'PUT', '/api/keys', { public: acc.public, backup: acc.backup }))
    await this.store.set(accountKeyName(relayOrigin(url), user.id), acc.secret)
    return { recoveryCode: acc.recoveryCode, fingerprint: acc.fingerprint }
  }

  /** 新裝置：用恢復碼解開 Relay 上的備份。 */
  async restore(url: string, code: string): Promise<void> {
    const user = await this.me(url)
    const mine = await this.myKeys(url)
    const current = mine.keys.find((k) => k.label === 'account' && k.current)
    if (!mine.backup || !current) throw new SyncError('e2ee-not-configured', '這個帳號還沒有設定端對端加密')
    let secret: string
    let pub: string
    try {
      ;[secret, pub] = this.crypto.restoreAccount(mine.backup, code)
    } catch {
      throw new SyncError('bad-recovery-code', '恢復碼不對（檢查有沒有打錯字、順序對不對）')
    }
    if (pub !== current.public) throw new SyncError('bad-recovery-code', '恢復碼和這個帳號目前的金鑰對不上')
    await this.store.set(accountKeyName(relayOrigin(url), user.id), secret)
  }

  /**
   * 給個人存取 token（MCP）一把金鑰：回傳私鑰（設定成 MCP 的 SHARE_DOC_KEY）。
   * 工作區金鑰由成員的 App 上線時自動補包給它。
   */
  async tokenKey(url: string, tokenId: string): Promise<string> {
    const acc = this.crypto.newAccount()
    fail(await this.accounts.call(url, 'PUT', `/api/keys/tokens/${encodeURIComponent(tokenId)}`, { public: acc.public }))
    return acc.secret
  }
}

export interface E2eeSessionOptions {
  config: SyncConfig
  accounts: RelayAccounts
  e2eeAccounts: E2eeAccounts
  engine: E2eeEngine
  crypto: E2eeCrypto
  /** 上次存的同步狀態（每個工作區一份）。 */
  loadState(): Uint8Array | null
  saveState(state: Uint8Array): void
  /** 用這把私鑰（MCP 的 token 金鑰）而不是帳號金鑰。 */
  secret?: () => string | null
  /** 訪客拿到新的文件金鑰：重新連線，讓 Relay 再送一次剛才解不開的內容。 */
  onNewKeys?: () => void
}

/** 連線期間多久檢查一次要不要補包、換金鑰（新成員設定好金鑰、有人被移除時，不用等誰重新連線）。 */
export const E2EE_MAINTAIN_MS = 30_000

/** 一個工作區的 E2EE：給 SyncClient 的 e2ee 選項用，連上之後補包、換金鑰。 */
export class E2eeSession {
  private room: string
  private url: string
  private me = ''
  private timer: ReturnType<typeof setInterval> | null = null
  private maintaining = false
  private indexTimer: ReturnType<typeof setTimeout> | null = null
  /** 上次上傳的權限索引（明文算的 hash）。 */
  private indexHash = ''

  constructor(private readonly opts: E2eeSessionOptions) {
    this.room = opts.config.room
    this.url = opts.config.url
  }

  private path(rest = '') {
    return `/api/rooms/${encodeURIComponent(this.room)}/e2ee${rest}`
  }

  private async keys(): Promise<RoomKeys> {
    return fail(await this.opts.accounts.call<RoomKeys>(this.url, 'GET', this.path()))
  }

  /** SyncClient 收到 Mode（generation > 0）時呼叫：拿金鑰、開始 session，回傳 Pull。 */
  async start(): Promise<Uint8Array> {
    const user = await this.opts.accounts.account(this.url)
    if (!user) throw new SyncError('auth', '需要登入這台 Relay')
    this.me = user.id
    const secret = this.opts.secret?.() ?? (await this.opts.e2eeAccounts.secret(this.url))?.secret
    if (!secret) throw new SyncError('e2ee-locked', '這個工作區開啟了端對端加密。請先在這台裝置設定金鑰，或用恢復碼還原')
    const keys = await this.keys()
    try {
      this.opts.engine.start(this.room, user.id, secret, this.loadState(), JSON.stringify(keys))
    } catch (e) {
      if (String(e).includes('e2ee-no-key')) throw new SyncError('e2ee-no-key', '還沒有人把這個工作區的金鑰給你，等其他成員上線後會自動補上')
      throw e
    }
    // 連上之後在背景補包、換金鑰（不擋住同步），之後定期再檢查
    const tick = () => {
      if (this.maintaining) return
      this.maintaining = true
      void this.maintain()
        .catch((e) => console.warn('[e2ee] 補包金鑰失敗', e))
        .finally(() => (this.maintaining = false))
    }
    setTimeout(tick, 0)
    if (!this.timer) {
      this.timer = setInterval(tick, E2EE_MAINTAIN_MS)
      ;(this.timer as { unref?: () => void }).unref?.()
    }
    return this.opts.engine.pull()
  }

  /** 停止定期檢查（停止同步、換工作區時）。 */
  dispose() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    if (this.indexTimer) clearTimeout(this.indexTimer)
    this.indexTimer = null
  }

  /** 本地修改之後（檔案樹、資料庫可能變了）：兩秒內沒有新的修改就更新權限索引。 */
  touched() {
    if (this.indexTimer) clearTimeout(this.indexTimer)
    this.indexTimer = setTimeout(() => {
      this.indexTimer = null
      void this.uploadIndex().catch((e) => console.warn('[e2ee] 更新權限索引失敗', e))
    }, 2000)
    ;(this.indexTimer as { unref?: () => void }).unref?.()
  }

  /** 成員：權限索引有變就上傳（Relay 用它決定送哪些密文給訪客）。 */
  private async uploadIndex() {
    if (this.opts.engine.generations().length === 0) return // 訪客沒有工作區金鑰
    const { hash, entries } = JSON.parse(this.opts.engine.index()) as { hash: string; entries: unknown[] }
    if (hash === this.indexHash) return
    const r = await this.opts.accounts.call(this.url, 'PUT', this.path('/index'), entries)
    if (r.ok) this.indexHash = hash
    else if (r.code !== 'forbidden') throw new SyncError(r.code, r.message) // 只能檢視的成員不能傳，沒關係
  }

  /** 存同步狀態（有變的話）。 */
  persist() {
    const s = this.opts.engine.takeState()
    if (!s) return
    const head = new TextEncoder().encode(this.stateTag())
    const out = new Uint8Array(head.length + s.length)
    out.set(head)
    out.set(s, head.length)
    this.opts.saveState(out)
  }

  /**
   * 同步狀態記的是「這台 Relay 的這個 room 收到第幾筆」：存的時候標上是哪裡的，
   * 工作區改同步到別的 Relay 或 room 時不能沿用（不然會跳過那邊的紀錄）。
   */
  private stateTag() {
    return `${relayOrigin(this.url)} ${this.room}\n`
  }

  private loadState(): Uint8Array {
    const saved = this.opts.loadState()
    const head = new TextEncoder().encode(this.stateTag())
    if (!saved || saved.length < head.length || !head.every((b, i) => saved[i] === b)) return new Uint8Array()
    return saved.subarray(head.length)
  }

  /**
   * 定期檢查：把我有的每一代金鑰補包給還沒拿到的成員；擁有者看到 rotate 就換一代；
   * 更新權限索引、把金鑰包給訪客。訪客：拿新的文件金鑰。
   */
  async maintain(): Promise<void> {
    const keys = await this.keys()
    if (this.opts.engine.generations().length === 0) {
      // 訪客
      if (this.opts.engine.refreshKeys(JSON.stringify(keys)) > 0) this.opts.onNewKeys?.()
      return
    }
    const missing = keys.holders.filter((h) => !h.wrapped)
    if (missing.length) {
      for (const g of this.opts.engine.generations()) {
        const wk = this.opts.engine.workspaceKey(g)
        if (!wk) continue
        const wraps: Wrap[] = missing.map((h) => ({ userId: h.userId, public: h.public, wrapped: this.opts.crypto.wrapKey(h.public, wk) }))
        fail(await this.opts.accounts.call(this.url, 'POST', this.path('/wrap'), { generation: g, keys: wraps }))
      }
    }
    const me = keys.holders.find((h) => h.userId === this.me)
    if (keys.rotate && me?.role === 'owner') return this.rotate(keys) // 換完會重連，之後再處理訪客
    if (me?.role === 'owner' || me?.role === 'editor') {
      await this.uploadIndex()
      await this.wrapGuests()
    }
  }

  /** 依本地的檔案樹，把訪客該拿到、還沒拿到的金鑰包給他（分享的頁面、底下新增的頁面、用到的圖片、換金鑰之後的新一代）。 */
  private async wrapGuests() {
    const guests = fail(await this.opts.accounts.call<unknown[]>(this.url, 'GET', this.path('/guests')))
    if (!guests.length) return
    const wraps = JSON.parse(this.opts.engine.guestWraps(JSON.stringify(guests))) as { userId: string; public: string; items: unknown[] }[]
    for (const w of wraps) {
      fail(await this.opts.accounts.call(this.url, 'POST', this.path(`/guests/${encodeURIComponent(w.userId)}`), { public: w.public, items: w.items }))
    }
  }

  /** 訪客側欄的頁面：E2EE 的工作區標題是加密的，在這裡解開。 */
  async sharedNodes(): Promise<RelaySharedNode[]> {
    const nodes = fail(await this.opts.accounts.call<(RelaySharedNode & { meta?: string })[]>(this.url, 'GET', `/api/rooms/${encodeURIComponent(this.room)}/shared`))
    return nodes.map(({ meta, ...n }) => {
      if (!meta) return n
      try {
        const m = JSON.parse(this.opts.engine.openMeta(n.id, meta)) as { title: string; order: string }
        return { ...n, title: m.title, order: m.order }
      } catch {
        return n // 還沒拿到那一頁的金鑰
      }
    })
  }

  /** 換一代金鑰：新金鑰包給目前的成員（被移除的人拿不到）。Relay 會斷開所有連線，大家用新金鑰重連。 */
  private async rotate(keys: RoomKeys) {
    const wk = this.opts.crypto.newWorkspaceKey()
    const wraps: Wrap[] = keys.holders.map((h) => ({ userId: h.userId, public: h.public, wrapped: this.opts.crypto.wrapKey(h.public, wk) }))
    const r = await this.opts.accounts.call(this.url, 'POST', this.path('/rotate'), { generation: keys.generation + 1, keys: wraps })
    // 別的裝置剛好也在換：沒關係
    if (!r.ok && r.code !== 'stale-key') throw new SyncError(r.code, r.message)
  }
}

/**
 * 把明文的工作區轉成 E2EE（擁有者；單向）。成功後 Relay 斷開所有連線，大家用 v3 重連。
 * 還沒設定帳號金鑰的成員先不會拿到金鑰，等他設定好、其他成員上線時自動補包。
 */
export async function convertToE2ee(opts: {
  config: SyncConfig
  accounts: RelayAccounts
  e2eeAccounts: E2eeAccounts
  crypto: E2eeCrypto
  source: ConvertSource
  onProgress?: (p: ConvertProgress) => void
}): Promise<void> {
  const { config, accounts, crypto, source } = opts
  const room = encodeURIComponent(config.room)
  const mine = await opts.e2eeAccounts.secret(config.url)
  if (!mine) throw new SyncError('e2ee-locked', '請先設定這台裝置的端對端加密金鑰')
  const call = async <T>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown) => fail(await accounts.call<T>(config.url, method, `/api/rooms/${room}/e2ee${path}`, body))
  await call('POST', '/begin')
  const wk = crypto.newWorkspaceKey()
  const docs = await source.docs()
  const blobs = await source.blobs()
  const total = docs.length + blobs.length
  let done = 0
  opts.onProgress?.({ done, total })
  for (const doc of docs) {
    const snap = crypto.sealSnapshot(config.room, mine.userId, mine.secret, wk, doc, await source.loadDoc(doc))
    await call('PUT', `/staging/docs/${encodeURIComponent(doc)}`, snap)
    opts.onProgress?.({ done: ++done, total })
  }
  for (const id of blobs) {
    const b = await source.getBlob(id)
    if (b) await call('PUT', `/staging/blobs/${crypto.blobRelayIdWith(wk, id)}`, crypto.sealBlobDataWith(wk, id, frameBlob(b.mime, b.data)))
    opts.onProgress?.({ done: ++done, total })
  }
  const keys = await call<RoomKeys>('GET', '')
  const wraps: Wrap[] = keys.holders.map((h) => ({ userId: h.userId, public: h.public, wrapped: crypto.wrapKey(h.public, wk) }))
  await call('POST', '/commit', { keys: wraps })
}
