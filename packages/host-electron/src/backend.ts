// 在 Electron main process（或測試時的 Node）裡執行：管理 workspace 清單，並把呼叫轉給 Rust（napi）。
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import { unzipSync } from 'fflate'
import {
  BLOB_GC_FIRST_DELAY_MS, BLOB_GC_INTERVAL_MS, BLOB_GRACE_MS, SEARCH_SAVE_INTERVAL_MS, blobStatusOf, clockNow, expandZips, relayOrigin, stripCommonRoot, validateSyncConfig, type Blob, type BlobGcReport, type BlobRef, type BlobStatus, type ExportedFile, type FormulaCheck, type GifInfo, type GifThumbsMeta, type ImportReport,
  type Backlink, type OpenTask, type CardPage, type E2eeAccountStatus, type RelaySharedNode, type GitHubConfig, type GitHubLink, type GitHubPushResult, type GitHubSettings, type RegisterInput, type RelayResult, type RelayUser, type SearchHit, type SyncConfig, type SyncStatus, type Version, type VersionMeta,
  type ViewResult, type WorkspaceInfo, aiConnectionInfo, aiKeyName, decodeAiConnection, nextAiConnection, performAiRequest, performAiStream, type AiConnectionInfo, type AiRequest, type AiResponse, type AiSlot,
} from '@share-doc/host-api'
import { fetchSnapshot, GitHubExporter, parseRepo } from '@share-doc/github-bridge'
import {
  BlobSync, convertToE2ee, E2eeAccounts, E2eeSession, moveToRelay, RelayAccounts, SyncClient, withTimeout,
  type BlobCipher, type E2eeCrypto, type E2eeEngine, type Method, type SyncEngine,
} from '@share-doc/sync-client'
import { MirrorWriter } from './mirror'

// @share-doc/native 是 CommonJS + 原生 .node 檔；用 default import，ESM（測試）和 CJS（Electron main）都能用。
import native from '@share-doc/native'
type NativeWorkspace = InstanceType<typeof native.NativeWorkspace>

const buf = (u: Uint8Array) => Buffer.from(u.buffer, u.byteOffset, u.byteLength)

/** E2EE 的金鑰函式（Rust）。 */
export const nativeCrypto: E2eeCrypto = {
  newAccount: () => JSON.parse(native.cryptoNewAccount()),
  restoreAccount: (backup, code) => native.cryptoRestoreAccount(backup, code) as [string, string],
  publicOf: (secret) => native.cryptoPublicOf(secret),
  fingerprint: (pub) => native.cryptoFingerprint(pub),
  newWorkspaceKey: () => native.cryptoNewWorkspaceKey(),
  wrapKey: (pub, key) => native.cryptoWrapKey(pub, key),
  sealSnapshot: (room, me, account, wk, doc, state) => new Uint8Array(native.e2eeSealSnapshot(room, me, account, wk, doc, buf(state))),
  blobRelayIdWith: (wk, id) => native.e2eeBlobRelayIdWith(wk, id),
  sealBlobDataWith: (wk, id, data) => new Uint8Array(native.e2eeSealBlobDataWith(wk, id, buf(data))),
  newDeviceRequest: () => native.cryptoNewDeviceRequest() as [string, string, string],
  deviceCode: (pub) => native.cryptoDeviceCode(pub),
  openDeviceApproval: (secret, sealed) => native.cryptoOpenDeviceApproval(secret, sealed),
  newLinkKey: () => native.cryptoNewLinkKey() as [string, string],
  rewrapLinkItems: (fragment, items, target) => native.cryptoRewrapLinkItems(fragment, items, target),
  sealGuestUpload: (inbox, id, data) => {
    const u = native.e2eeSealGuestUpload(inbox, id, buf(data))
    return { relay: u.relay, record: u.record, sealed: new Uint8Array(u.sealed) }
  },
  openGuestUpload: (record, sealed) => new Uint8Array(native.e2eeOpenGuestUpload(record, buf(sealed))),
}

/** 存 token 之類的機密。Electron 用 safeStorage（系統鑰匙圈）加密；測試用記憶體。 */
export interface SecretStore {
  get(key: string): string | null
  set(key: string, value: string | null): void
}

/** Relay 登入 token 在 SecretStore 裡的 key（MCP server 用個人存取 token 時直接放進去）。 */
export const relayTokenKey = (origin: string) => `relay-token:${origin}`

export class MemorySecrets implements SecretStore {
  private m = new Map<string, string>()
  get(key: string) {
    return this.m.get(key) ?? null
  }
  set(key: string, value: string | null) {
    if (value === null) this.m.delete(key)
    else this.m.set(key, value)
  }
}

export interface BackendOptions {
  secrets?: SecretStore
  /** GitHub API 的位址（測試時換成假的伺服器）。 */
  githubApi?: string
  /** 自動推送：停止編輯多久之後推（毫秒）。 */
  githubDelay?: number
  /** E2EE 用這把私鑰（MCP 的 token 金鑰，SHARE_DOC_KEY），不用帳號金鑰。 */
  e2eeKey?: string
  /** AI 請求用的 fetch（測試時換成假的）。 */
  fetch?: typeof fetch
}

interface Registry {
  version: 1
  workspaces: WorkspaceInfo[]
}

export class DesktopBackend {
  private current: { id: string; ws: NativeWorkspace } | null = null
  private listeners = new Set<(docId: string, update: Uint8Array) => void>()
  private sync: SyncClient | null = null
  private blobs: BlobSync | null = null
  private gcTimer: ReturnType<typeof setTimeout> | null = null
  private mirror: MirrorWriter | null = null
  private github: GitHubExporter | null = null
  private syncState: SyncStatus = { state: 'off' }
  private statusListeners = new Set<(s: SyncStatus) => void>()
  private awarenessListeners = new Set<(payload: Uint8Array) => void>()
  private e2ee: E2eeSession | null = null
  private persistTimer: ReturnType<typeof setTimeout> | null = null
  private searchSaveTimer: ReturnType<typeof setInterval> | null = null

  private readonly secrets: SecretStore
  /** Relay 的帳號；token 跟 GitHub token 一樣存在 SecretStore（系統鑰匙圈加密）。 */
  private readonly accounts: RelayAccounts
  /** E2EE 的帳號金鑰；私鑰也存在 SecretStore。 */
  private readonly e2eeAccounts: E2eeAccounts

  constructor(
    private readonly root: string,
    private readonly opts: BackendOptions = {},
  ) {
    this.secrets = opts.secrets ?? new MemorySecrets()
    this.accounts = new RelayAccounts({
      get: (origin) => this.secrets.get(relayTokenKey(origin)),
      set: (origin, token) => this.secrets.set(relayTokenKey(origin), token),
    })
    this.e2eeAccounts = new E2eeAccounts(this.accounts, nativeCrypto, this.secrets)
    // 登入、登出這台 Relay：目前的工作區用新的 token 重新連線
    this.accounts.onChange((origin) => {
      const c = this.getSyncConfig()
      if (c && relayOrigin(c.url) === origin && this.current) {
        this.stopSync()
        this.startSync()
      }
    })
    mkdirSync(join(root, 'workspaces'), { recursive: true })
    this.cleanOrphanDirs()
  }

  private get registryPath() {
    return join(this.root, 'workspaces.json')
  }

  private readRegistry(): Registry {
    try {
      return JSON.parse(readFileSync(this.registryPath, 'utf8')) as Registry
    } catch {
      return { version: 1, workspaces: [] }
    }
  }

  private writeRegistry(r: Registry) {
    // 先寫暫存檔再改名，避免寫到一半當機把清單弄壞。
    const tmp = `${this.registryPath}.tmp`
    writeFileSync(tmp, JSON.stringify(r, null, 2))
    renameSync(tmp, this.registryPath)
  }

  workspaceDir(id: string) {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error(`不合法的 workspace id：${id}`)
    return join(this.root, 'workspaces', id)
  }

  listWorkspaces(): WorkspaceInfo[] {
    return this.readRegistry().workspaces
  }

  createWorkspace(name: string): WorkspaceInfo {
    const info: WorkspaceInfo = { id: randomUUID(), name: name.trim() || '未命名', createdAt: Date.now() }
    mkdirSync(this.workspaceDir(info.id), { recursive: true })
    const r = this.readRegistry()
    r.workspaces.push(info)
    this.writeRegistry(r)
    return info
  }

  renameWorkspace(id: string, name: string) {
    const r = this.readRegistry()
    const w = r.workspaces.find((x) => x.id === id)
    if (!w) throw new Error(`找不到 workspace：${id}`)
    w.name = name.trim() || w.name
    this.writeRegistry(r)
  }

  /** 目前打開的工作區。 */
  get currentWorkspaceId(): string | null {
    return this.current?.id ?? null
  }

  openWorkspace(id: string) {
    if (!this.listWorkspaces().some((w) => w.id === id)) throw new Error(`找不到 workspace：${id}`)
    if (this.current?.id === id) return
    this.stopSync()
    this.stopMirror()
    this.stopGc()
    this.stopSearchSave()
    const dir = this.workspaceDir(id)
    mkdirSync(dir, { recursive: true })
    this.current = { id, ws: native.NativeWorkspace.open(join(dir, 'workspace.sqlite')) }
    this.startSync()
    this.startMirror()
    this.scheduleGc(BLOB_GC_FIRST_DELAY_MS)
    this.startSearchSave()
    this.github?.dispose()
    this.github = this.createGitHub(id)
  }

  /** 刪掉這台裝置上的 workspace（不能是目前打開的）。Windows 上還開著的檔案刪不掉，下次啟動時再清。 */
  deleteWorkspace(id: string) {
    if (this.current?.id === id) throw new Error('不能刪掉目前打開的工作區，請先切換到別的工作區')
    const r = this.readRegistry()
    if (!r.workspaces.some((w) => w.id === id)) throw new Error(`找不到 workspace：${id}`)
    r.workspaces = r.workspaces.filter((w) => w.id !== id)
    this.writeRegistry(r)
    this.secrets.set(`github-token:${id}`, null)
    try {
      rmSync(this.workspaceDir(id), { recursive: true, force: true })
    } catch (e) {
      console.warn('[workspace] 刪除資料夾失敗，下次啟動時再清', e)
    }
  }

  /** 清掉不在清單裡的工作區資料夾（上次刪除時檔案還開著）。 */
  private cleanOrphanDirs() {
    const known = new Set(this.readRegistry().workspaces.map((w) => w.id))
    let dirs: string[] = []
    try {
      dirs = readdirSync(join(this.root, 'workspaces'))
    } catch {
      return
    }
    for (const d of dirs) {
      if (/^[0-9a-f-]{36}$/.test(d) && !known.has(d)) {
        try {
          rmSync(join(this.root, 'workspaces', d), { recursive: true, force: true })
        } catch {
          /* 還在用：下次再清 */
        }
      }
    }
  }

  /** 擁有者：下載 Relay 上整個工作區的備份。 */
  async relayBackup(): Promise<RelayResult<{ fileName: string; data: Uint8Array }>> {
    const c = this.getSyncConfig()
    if (!c) return { ok: false, code: 'not-synced', message: '這個工作區沒有同步到 Relay' }
    const r = await this.accounts.bytes(c.url, `/api/rooms/${encodeURIComponent(c.room)}/backup`)
    if (!r.ok) return r
    const name = this.listWorkspaces().find((w) => w.id === this.current?.id)?.name ?? c.room
    return { ok: true, data: { fileName: `${name}-${new Date().toISOString().slice(0, 10)}.sdbackup`, data: r.data } }
  }

  /** 擁有者：搬到另一台 Relay，成功後同步改到那裡。 */
  async relayMove(url: string, room?: string): Promise<RelayResult<{ room: string; skipped: string[] }>> {
    const c = this.getSyncConfig()
    if (!c) return { ok: false, code: 'not-synced', message: '這個工作區沒有同步到 Relay' }
    const r = await this.result(() => moveToRelay(this.accounts, c, url, room))
    if (r.ok) this.setSyncConfig({ url, room: r.data.room })
    return r
  }

  /** 退出目前的工作區（成員移除自己、訪客拿掉分享給自己的頁面），停止同步。本機的副本留著。 */
  async leaveWorkspace(): Promise<RelayResult<null>> {
    const c = this.getSyncConfig()
    if (!c || !this.current) return { ok: false, code: 'not-synced', message: '這個工作區沒有同步到 Relay' }
    const user = await this.accounts.account(c.url)
    if (!user) return { ok: false, code: 'auth', message: '需要登入這台 Relay' }
    const room = encodeURIComponent(c.room)
    let r = await this.accounts.call(c.url, 'DELETE', `/api/rooms/${room}/members/${encodeURIComponent(user.id)}`)
    // 不是成員：可能是訪客
    if (!r.ok && (r.code === 'not-found' || r.code === 'forbidden')) r = await this.accounts.call(c.url, 'DELETE', `/api/rooms/${room}/shared`)
    if (!r.ok && r.code !== 'not-found' && r.code !== 'forbidden') return r
    this.setSyncConfig(null)
    rmSync(join(this.workspaceDir(this.current.id), 'e2ee-state.json'), { force: true })
    return { ok: true, data: null }
  }

  private ws(): NativeWorkspace {
    if (!this.current) throw new Error('尚未打開任何 workspace')
    return this.current.ws
  }

  openDoc(docId: string): Uint8Array {
    return new Uint8Array(this.ws().loadDoc(docId))
  }

  pushUpdate(docId: string, update: Uint8Array) {
    this.ws().applyUpdate(docId, Buffer.from(update.buffer, update.byteOffset, update.byteLength))
    this.sync?.pushLocal(docId, update)
    if (this.syncState.e2ee) this.e2ee?.touched()
    this.mirror?.schedule()
    this.github?.schedule()
  }

  // ── AI 連線（key 存在 SecretStore） ──

  private aiStored(slot: AiSlot) {
    return decodeAiConnection(this.secrets.get(aiKeyName(slot)))
  }

  aiConnection(slot: AiSlot): AiConnectionInfo | null {
    return aiConnectionInfo(this.aiStored(slot))
  }

  aiSaveConnection(slot: AiSlot, baseUrl: string, key: string | null): AiConnectionInfo {
    const next = nextAiConnection(this.aiStored(slot), baseUrl, key)
    this.secrets.set(aiKeyName(slot), JSON.stringify(next))
    return aiConnectionInfo(next)!
  }

  aiForget(slot: AiSlot) {
    this.secrets.set(aiKeyName(slot), null)
  }

  aiRequest(req: AiRequest): Promise<AiResponse> {
    return performAiRequest(req, this.aiStored(req.slot), this.opts.fetch)
  }

  aiStream(req: AiRequest, onChunk: (text: string) => void, signal?: AbortSignal): Promise<AiResponse> {
    return performAiStream(req, this.aiStored(req.slot), onChunk, signal, this.opts.fetch)
  }

  // ── GitHub ──

  private updateEntry(id: string, f: (w: WorkspaceInfo) => void) {
    const r = this.readRegistry()
    const w = r.workspaces.find((x) => x.id === id)
    if (!w) throw new Error(`找不到 workspace：${id}`)
    f(w)
    this.writeRegistry(r)
  }

  private createGitHub(id: string) {
    const tokenKey = `github-token:${id}`
    return new GitHubExporter(
      {
        getLink: () => this.readRegistry().workspaces.find((w) => w.id === id)?.github ?? null,
        setLink: (link: GitHubLink | null) =>
          this.updateEntry(id, (w) => {
            if (link) w.github = JSON.parse(JSON.stringify(link)) as GitHubLink // 去掉 undefined 欄位
            else delete w.github
          }),
        getToken: () => this.secrets.get(tokenKey),
        setToken: (token) => this.secrets.set(tokenKey, token),
        exportFiles: () => this.exportFiles(),
      },
      { api: this.opts.githubApi, delay: this.opts.githubDelay },
    )
  }

  private gh() {
    if (!this.github) throw new Error('尚未打開任何 workspace')
    return this.github
  }

  getGitHubConfig(): Promise<GitHubConfig | null> {
    return this.gh().config()
  }

  setGitHubConfig(s: GitHubSettings | null): Promise<void> {
    return this.gh().configure(s)
  }

  pushToGitHub(): Promise<GitHubPushResult> {
    return this.gh().push()
  }

  /** 下載 GitHub 上的分支，匯入成新的工作區並打開它。 */
  async importFromGitHub(input: { repo: string; branch?: string; token?: string }) {
    const { name } = parseRepo(input.repo)
    const snap = await fetchSnapshot({ repo: input.repo, branch: input.branch || undefined, token: input.token || undefined, api: this.opts.githubApi })
    return this.importFiles(name, snap.files)
  }

  // ── 鏡像資料夾 ──

  getMirror(): string | null {
    const id = this.current?.id
    return (id && this.readRegistry().workspaces.find((w) => w.id === id)?.mirror) || null
  }

  /** 開啟（dir）或關閉（null）鏡像；開啟時立刻寫出一次。 */
  setMirror(dir: string | null): string | null {
    const id = this.current?.id
    if (!id) throw new Error('尚未打開任何 workspace')
    if (dir) MirrorWriter.check(dir)
    const r = this.readRegistry()
    const w = r.workspaces.find((x) => x.id === id)
    if (!w) throw new Error(`找不到 workspace：${id}`)
    if (dir) w.mirror = dir
    else delete w.mirror
    this.writeRegistry(r)
    this.stopMirror()
    this.startMirror()
    return dir
  }

  /** 測試用：立刻寫出還沒寫的修改。 */
  flushMirror() {
    return this.mirror?.flush() ?? null
  }

  private startMirror() {
    const dir = this.getMirror()
    if (!dir || !this.current) return
    const ws = this.current.ws
    this.mirror = new MirrorWriter(dir, () => ({
      exportWorkspace: () => ws.exportWorkspace(),
      getBlob: (id) => ws.getBlob(id),
    }))
    try {
      this.mirror.flush()
    } catch (e) {
      console.error('[mirror] 寫出失敗', e)
    }
  }

  private stopMirror() {
    this.mirror?.dispose()
    this.mirror = null
  }

  // ── 同步（Relay） ──

  getSyncConfig(): SyncConfig | null {
    const id = this.current?.id
    return (id && this.readRegistry().workspaces.find((w) => w.id === id)?.sync) || null
  }

  setSyncConfig(config: SyncConfig | null) {
    const id = this.current?.id
    if (!id) throw new Error('尚未打開任何 workspace')
    const c = config ? validateSyncConfig(config) : null
    const r = this.readRegistry()
    const w = r.workspaces.find((x) => x.id === id)
    if (!w) throw new Error(`找不到 workspace：${id}`)
    if (c) w.sync = c
    else delete w.sync
    this.writeRegistry(r)
    this.stopSync()
    this.startSync()
  }

  // ── Relay 的帳號 ──

  relayAccount(url: string): Promise<RelayUser | null> {
    return this.accounts.account(url)
  }

  relayLogin(url: string, email: string, password: string): Promise<RelayResult<RelayUser>> {
    return this.accounts.login(url, email, password)
  }

  relayRegister(url: string, input: RegisterInput): Promise<RelayResult<RelayUser>> {
    return this.accounts.register(url, input)
  }

  relayLogout(url: string): Promise<void> {
    return this.accounts.logout(url)
  }

  relayMagicLink(url: string, email: string) {
    return this.accounts.magicStart(url, email)
  }

  relayMagicPoll(url: string, id: string) {
    return this.accounts.magicPoll(url, id)
  }

  relayCall<T>(url: string, method: Method, path: string, body?: unknown): Promise<RelayResult<T>> {
    return this.accounts.call<T>(url, method, path, body)
  }

  // ── E2EE（設計見 docs/architecture.md 第 6 節） ──

  /** 把 SyncError 之類的錯誤變成 RelayResult（UI 顯示訊息）。 */
  private async result<T>(f: () => Promise<T>): Promise<RelayResult<T>> {
    try {
      return { ok: true, data: await f() }
    } catch (e) {
      const code = (e as { code?: string })?.code ?? 'e2ee'
      return { ok: false, code, message: e instanceof Error ? e.message : String(e) }
    }
  }

  /** 金鑰設定好、還原了：目前的工作區如果同步到這台 Relay，重新連線。 */
  private restartSyncFor(url: string) {
    const c = this.getSyncConfig()
    if (c && this.current && relayOrigin(c.url) === relayOrigin(url)) {
      this.stopSync()
      this.startSync()
    }
  }

  /** 訪客：分享給自己的頁面（E2EE 的工作區在這裡解開標題）。 */
  async relaySharedNodes(): Promise<RelayResult<RelaySharedNode[]>> {
    const c = this.getSyncConfig()
    if (!c) return { ok: false, code: 'not-synced', message: '這個工作區沒有同步' }
    if (this.syncState.e2ee && this.e2ee) {
      const e2ee = this.e2ee
      return this.result(() => e2ee.sharedNodes())
    }
    return this.accounts.call<RelaySharedNode[]>(c.url, 'GET', `/api/rooms/${encodeURIComponent(c.room)}/shared`)
  }

  e2eeStatus(url: string): Promise<RelayResult<E2eeAccountStatus>> {
    return this.result(() => this.e2eeAccounts.status(url))
  }

  /** 設定帳號金鑰，回傳恢復碼（只有這一次看得到）。 */
  async e2eeSetup(url: string): Promise<RelayResult<{ recoveryCode: string; fingerprint: string }>> {
    const r = await this.result(() => this.e2eeAccounts.setup(url))
    if (r.ok) this.restartSyncFor(url)
    return r
  }

  async e2eeRestore(url: string, code: string): Promise<RelayResult<null>> {
    const r = await this.result(async () => {
      await this.e2eeAccounts.restore(url, code)
      return null
    })
    if (r.ok) this.restartSyncFor(url)
    return r
  }

  private linksKey = (url: string, room: string) => `e2ee-links:${relayOrigin(url)}:${room}`

  private pendingLinks(url: string, room: string): { code: string; key: string }[] {
    try {
      return JSON.parse(this.secrets.get(this.linksKey(url, room)) ?? '[]') as { code: string; key: string }[]
    } catch {
      return []
    }
  }

  private setPendingLinks(url: string, room: string, links: { code: string; key: string }[]) {
    this.secrets.set(this.linksKey(url, room), links.length ? JSON.stringify(links) : null)
  }

  /** 擁有者：給分享連結一把金鑰（放進網址 `#k=`）。 */
  async e2eeLinkKey(docId: string): Promise<RelayResult<string>> {
    const e2ee = this.e2ee
    if (!e2ee || !this.syncState.e2ee) return { ok: false, code: 'not-e2ee', message: '這個工作區沒有開啟端對端加密' }
    return this.result(() => e2ee.linkKey(docId))
  }

  /** 接受了帶金鑰的分享連結：記下來，連到那個工作區時用它拿金鑰（這個工作區正在同步的話重新連線）。 */
  async e2eeAddLink(url: string, room: string, code: string, key: string) {
    const links = this.pendingLinks(url, room).filter((l) => l.code !== code)
    this.setPendingLinks(url, room, [...links, { code, key }])
    const c = this.getSyncConfig()
    if (c && this.current && relayOrigin(c.url) === relayOrigin(url) && c.room === room) {
      this.stopSync()
      this.startSync()
    }
  }

  e2eeRequestDevice(url: string) {
    return this.result(() => this.e2eeAccounts.requestDevice(url))
  }

  async e2eeCheckDevice(url: string, id: string): Promise<RelayResult<boolean>> {
    const r = await this.result(() => this.e2eeAccounts.checkDevice(url, id))
    if (r.ok && r.data) this.restartSyncFor(url)
    return r
  }

  e2eeDeviceRequests(url: string) {
    return this.result(() => this.e2eeAccounts.deviceRequests(url))
  }

  e2eeApproveDevice(url: string, id: string) {
    return this.result(async () => {
      await this.e2eeAccounts.approveDevice(url, id)
      return null
    })
  }

  e2eeRejectDevice(url: string, id: string) {
    return this.result(async () => {
      await this.e2eeAccounts.rejectDevice(url, id)
      return null
    })
  }

  /** 給個人存取 token（MCP）一把金鑰，回傳私鑰（MCP 的 SHARE_DOC_KEY）。 */
  e2eeTokenKey(url: string, tokenId: string): Promise<RelayResult<string>> {
    return this.result(() => this.e2eeAccounts.tokenKey(url, tokenId))
  }

  /** 把目前的工作區轉成 E2EE（擁有者；單向）。轉完 Relay 會斷線，自動用新的方式重連。 */
  async e2eeEnable(): Promise<RelayResult<null>> {
    const config = this.getSyncConfig()
    if (!config || !this.current) return { ok: false, code: 'not-synced', message: '這個工作區還沒有同步到 Relay' }
    const ws = this.current.ws
    return this.result(async () => {
      await convertToE2ee({
        config,
        accounts: this.accounts,
        e2eeAccounts: this.e2eeAccounts,
        crypto: nativeCrypto,
        source: {
          docs: () => ws.listDocs(),
          loadDoc: (id) => new Uint8Array(ws.loadDoc(id)),
          blobs: () => ws.referencedBlobs().filter((id) => ws.hasBlob(id)),
          getBlob: (id) => {
            const b = ws.getBlob(id)
            return b ? { mime: b.mime, data: new Uint8Array(b.data) } : null
          },
        },
      })
      return null
    })
  }

  syncStatus(): SyncStatus {
    return this.syncState
  }

  onSyncStatus(cb: (s: SyncStatus) => void) {
    this.statusListeners.add(cb)
    return () => this.statusListeners.delete(cb)
  }

  /** 游標、在線狀態：沒有連線時丟掉。 */
  sendAwareness(payload: Uint8Array) {
    this.sync?.pushAwareness(payload)
  }

  onAwareness(cb: (payload: Uint8Array) => void) {
    this.awarenessListeners.add(cb)
    return () => this.awarenessListeners.delete(cb)
  }

  private setSyncState(s: SyncStatus) {
    this.syncState = s
    for (const l of this.statusListeners) l(s)
  }

  private startSync() {
    const config = this.getSyncConfig()
    if (!config || !this.current) return
    const ws = this.current.ws
    const dir = this.workspaceDir(this.current.id)
    const engine: SyncEngine = {
      hello: (room, client) => new Uint8Array(ws.syncHello(room, client)),
      auth: (token) => new Uint8Array(ws.syncAuth(token)),
      manifest: () => new Uint8Array(ws.syncManifest()),
      encodeUpdate: (docId, update) => {
        const m = ws.syncEncodeUpdate(docId, buf(update))
        return m ? new Uint8Array(m) : null
      },
      encodeAwareness: (payload) => new Uint8Array(ws.syncEncodeAwareness(buf(payload))),
      disconnected: () => ws.syncDisconnected(),
      receive(data) {
        const r = ws.syncReceive(buf(data))
        switch (r.kind) {
          case 'welcome':
            return { kind: 'welcome', version: r.version ?? 0 }
          case 'mode':
            return { kind: 'mode', generation: r.generation ?? 0 }
          case 'error':
            return { kind: 'error', code: r.code ?? '', message: r.message ?? '' }
          case 'awareness':
            return { kind: 'awareness', payload: new Uint8Array(r.payload ?? []) }
          case 'access':
            return { kind: 'access', role: r.role ?? '', docs: (r.docs ?? []).map((d) => [d.docId, d.role] as [string, string]) }
          default:
            return {
              kind: 'sync',
              replies: r.replies.map((x) => new Uint8Array(x)),
              applied: r.applied.map((a) => ({ docId: a.docId, update: new Uint8Array(a.update) })),
            }
        }
      },
    }
    const e2eeEngine: E2eeEngine = {
      start: (room, me, account, state, keys) => ws.e2eeStart(room, me, account, buf(state), keys),
      stop: () => ws.e2eeStop(),
      pull: () => new Uint8Array(ws.e2eePull()),
      takeState: () => {
        const s = ws.e2eeTakeState()
        return s ? new Uint8Array(s) : null
      },
      generations: () => ws.e2eeGenerations(),
      workspaceKey: (g) => ws.e2eeWorkspaceKey(g) ?? null,
      blobRelayId: (id) => ws.e2eeBlobRelayId(id),
      sealBlob: (id, data) => new Uint8Array(ws.e2eeSealBlob(id, buf(data))),
      openBlob: (id, sealed) => new Uint8Array(ws.e2eeOpenBlob(id, buf(sealed))),
      refreshKeys: (keys) => ws.e2eeRefreshKeys(keys),
      index: () => ws.e2eeIndex(),
      guestWraps: (guests) => ws.e2eeGuestWraps(guests),
      openMeta: (doc, meta) => ws.e2eeOpenMeta(doc, meta),
      inboxPublic: () => ws.e2eeInboxPublic(),
      openInbox: (g, record) => ws.e2eeOpenInbox(g, record),
    }
    // E2EE 的同步狀態（收到第幾筆、哪些文件有沒送出的修改）存在工作區資料夾
    const statePath = join(dir, 'e2ee-state.json')
    const e2ee = new E2eeSession({
      config,
      accounts: this.accounts,
      e2eeAccounts: this.e2eeAccounts,
      engine: e2eeEngine,
      crypto: nativeCrypto,
      loadState: () => (existsSync(statePath) ? new Uint8Array(readFileSync(statePath)) : null),
      saveState: (state) => {
        writeFileSync(`${statePath}.tmp`, state)
        renameSync(`${statePath}.tmp`, statePath)
      },
      secret: this.opts.e2eeKey ? () => this.opts.e2eeKey ?? null : undefined,
      blobs: {
        downloadRaw: (id) => this.blobs?.downloadRaw(id) ?? Promise.resolve(null),
        uploadRaw: async (id, data) => this.blobs?.uploadRaw(id, data),
        deleteRaw: async (id) => this.blobs?.deleteRaw(id),
      },
      importBlob: async (id, mime, data) => {
        if (ws.putBlob(buf(data), mime).id !== id) throw new Error(`訪客上傳的圖片內容跟 ID 不符：${id}`)
        await this.blobs?.upload(id, mime, data)
      },
      pendingLinks: {
        list: () => this.pendingLinks(config.url, config.room),
        done: (code) => this.setPendingLinks(config.url, config.room, this.pendingLinks(config.url, config.room).filter((l) => l.code !== code)),
      },
      // 訪客拿到新的文件金鑰：重新連線，Relay 會再送一次剛才解不開的內容
      onNewKeys: () =>
        setTimeout(() => {
          if (this.e2ee !== e2ee) return
          this.stopSync()
          this.startSync()
        }, 0),
    })
    this.e2ee = e2ee
    const cipher: BlobCipher = {
      relayId: (id) => e2eeEngine.blobRelayId(id),
      seal: (id, data) => e2eeEngine.sealBlob(id, data),
      open: (id, sealed) => e2eeEngine.openBlob(id, sealed),
    }
    this.sync = new SyncClient({
      config,
      engine,
      client: 'desktop',
      token: () => this.accounts.token(config.url),
      e2ee: () => e2ee.start(),
      onActivity: () => this.schedulePersist(),
      onApplied: (docId, update) => {
        this.emitUpdate(docId, update)
        this.mirror?.schedule()
        this.github?.schedule()
        this.blobs?.scheduleReconcile() // 別人可能貼了新圖片
      },
      onAwareness: (payload) => {
        for (const l of this.awarenessListeners) l(payload)
      },
      onStatus: (s) => {
        this.setSyncState(s)
        // 連上 Relay：補齊雙方缺的圖片
        if (s.state === 'online') this.blobs?.reconcile().catch((e) => console.warn('[blob] 補齊失敗', e))
      },
    })
    this.blobs = new BlobSync(config, {
      list: () => ws.listBlobs(),
      get: (id) => {
        const b = ws.getBlob(id)
        return b ? { mime: b.mime, data: new Uint8Array(b.data) } : null
      },
      put: (id, mime, data) => {
        if (ws.putBlob(buf(data), mime).id !== id) throw new Error(`blob 內容跟 ID 不符：${id}`)
      },
      referenced: () => ws.referencedBlobs(),
      unused: () => ws.unusedBlobs(),
    }, {
      token: () => this.accounts.token(config.url),
      cipher: () => (this.syncState.e2ee ? cipher : null),
      uploadUnmapped: (id, b) => e2ee.guestUpload(id, b.mime, b.data),
    })
    this.sync.start()
  }

  /** E2EE 的同步狀態：有變動後一秒內存檔。 */
  private schedulePersist() {
    if (this.persistTimer || !this.e2ee) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      try {
        this.e2ee?.persist()
      } catch (e) {
        console.warn('[e2ee] 存同步狀態失敗', e)
      }
    }, 1000)
    this.persistTimer.unref?.()
  }

  private stopSync() {
    if (this.persistTimer) clearTimeout(this.persistTimer)
    this.persistTimer = null
    try {
      this.e2ee?.persist()
    } catch (e) {
      console.warn('[e2ee] 存同步狀態失敗', e)
    }
    this.current?.ws.e2eeStop()
    this.e2ee?.dispose()
    this.e2ee = null
    this.sync?.stop()
    this.sync = null
    this.blobs?.dispose()
    this.blobs = null
    this.setSyncState({ state: 'off' })
  }

  /** 關閉 App 前呼叫。 */
  dispose() {
    this.stopSync()
    this.stopMirror()
    this.stopGc()
    this.stopSearchSave()
    this.github?.dispose()
  }

  /** 存進本地；同步中的話順便上傳（最多等 10 秒，失敗的話下次補齊時再傳）。 */
  async putBlob(data: Uint8Array, mime: string): Promise<BlobRef> {
    const ref = this.ws().putBlob(Buffer.from(data.buffer, data.byteOffset, data.byteLength), mime)
    if (this.blobs && this.syncState.state === 'online') {
      // E2EE 的訪客沒有工作區的命名金鑰：走收件匣（見 E2eeSession.guestUpload）
      const up = this.syncState.e2ee && this.syncState.guest && this.e2ee ? this.e2ee.guestUpload(ref.id, mime, data) : this.blobs.upload(ref.id, mime, data)
      await withTimeout(up.catch((e) => console.warn('[blob] 上傳失敗，稍後補傳', e)), 10_000)
    }
    return ref
  }

  /** 搜尋索引有變的話存進 SQLite，下次開啟時只重建改過的文件（見 crates/core/src/search.rs）。 */
  saveSearchIndex(): boolean {
    if (!this.current) return false
    try {
      return this.current.ws.saveSearchIndex()
    } catch (e) {
      console.warn('[search] 存索引失敗', e)
      return false
    }
  }

  private startSearchSave() {
    this.searchSaveTimer = setInterval(() => this.saveSearchIndex(), SEARCH_SAVE_INTERVAL_MS)
    this.searchSaveTimer.unref?.()
  }

  /** 換工作區或關閉 App：先把索引存起來。 */
  private stopSearchSave() {
    if (this.searchSaveTimer) clearInterval(this.searchSaveTimer)
    this.searchSaveTimer = null
    this.saveSearchIndex()
  }

  /** 清掉沒人用的 blob（規則見 crates/core/src/gc.rs）。 */
  collectUnusedBlobs(opts: { now?: number; graceMs?: number } = {}): BlobGcReport {
    const r = this.ws().gcBlobs(opts.now ?? Date.now(), opts.graceMs ?? BLOB_GRACE_MS)
    return { used: r.used, pending: r.pending, deleted: r.deleted, freed: r.freed }
  }

  private scheduleGc(delay: number) {
    this.gcTimer = setTimeout(() => {
      try {
        const r = this.collectUnusedBlobs()
        if (r.deleted.length) console.info(`[blob] 清掉 ${r.deleted.length} 個沒人用的檔案（${(r.freed / 1048576).toFixed(1)} MB）`)
        // E2EE：Relay 看不到誰在用，可以編輯的人清掉本地的同時也刪 Relay 上的
        const role = this.syncState.role
        if (r.deleted.length && this.syncState.e2ee && (role === 'owner' || role === 'editor')) {
          this.blobs?.deleteRemote(r.deleted).catch((e) => console.warn('[blob] 刪除 Relay 上的 blob 失敗', e))
        }
      } catch (e) {
        console.warn('[blob] 清理失敗', e)
      }
      this.scheduleGc(BLOB_GC_INTERVAL_MS)
    }, delay)
    this.gcTimer.unref?.() // 不要因為這個計時器讓 Node 不能結束
  }

  private stopGc() {
    if (this.gcTimer) clearTimeout(this.gcTimer)
    this.gcTimer = null
  }

  blobStatus(ids: string[]): Record<string, BlobStatus> {
    const ws = this.ws()
    return Object.fromEntries(ids.map((id) => [id, blobStatusOf(ws.hasBlob(id), !!this.blobs, !!this.blobs?.isRemote(id))]))
  }

  /** 本地沒有的話，同步中就去 Relay 下載。 */
  async getBlob(id: string): Promise<Blob | null> {
    const b = this.ws().getBlob(id)
    if (b) return { mime: b.mime, data: new Uint8Array(b.data) }
    if (!this.blobs) return null
    return this.blobs.download(id).catch((e) => {
      console.warn('[blob] 下載失敗', e)
      return null
    })
  }

  /** GIF 的解碼在 Rust 端，直接讀本地的 blob：先確保已經下載。 */
  private async ensureBlob(id: string) {
    if (this.blobs && !this.ws().hasBlob(id)) await this.getBlob(id)
  }

  queryView(dbId: string, viewId: string): ViewResult {
    const { nowMs, tzOffsetMin } = clockNow()
    return JSON.parse(this.ws().queryView(dbId, viewId, nowMs, tzOffsetMin)) as ViewResult
  }

  checkFormula(dbId: string, expression: string): FormulaCheck {
    return JSON.parse(this.ws().checkFormula(dbId, expression)) as FormulaCheck
  }

  async gifInfo(blobId: string): Promise<GifInfo> {
    await this.ensureBlob(blobId)
    return JSON.parse(await this.ws().gifInfo(blobId)) as GifInfo
  }

  async gifFrame(blobId: string, index: number): Promise<Uint8Array> {
    await this.ensureBlob(blobId)
    const f = await this.ws().gifFrame(blobId, index)
    return new Uint8Array(f.buffer, f.byteOffset, f.byteLength)
  }

  async gifThumbnails(blobId: string, max: number, height: number): Promise<{ meta: GifThumbsMeta; data: Uint8Array }> {
    await this.ensureBlob(blobId)
    const r = await this.ws().gifThumbnails(blobId, max, height)
    return { meta: JSON.parse(r.meta) as GifThumbsMeta, data: new Uint8Array(r.data) }
  }

  search(query: string, limit = 50): SearchHit[] {
    return JSON.parse(this.ws().search(query, limit)) as SearchHit[]
  }

  backlinks(title: string): Backlink[] {
    return JSON.parse(this.ws().backlinks(title)) as Backlink[]
  }

  cardPages(limit = 2000): CardPage[] {
    return JSON.parse(this.ws().cardPages(limit)) as CardPage[]
  }

  openTasks(limit = 500): OpenTask[] {
    return JSON.parse(this.ws().openTasks(limit)) as OpenTask[]
  }

  // ── 版本歷史（存在工作區的 SQLite，見 sd_core::history） ──
  listVersions(docId: string): VersionMeta[] {
    return JSON.parse(this.ws().listVersions(docId)) as VersionMeta[]
  }

  getVersion(id: string): Version | null {
    const v = this.ws().getVersion(id)
    return v ? (JSON.parse(v) as Version) : null
  }

  saveVersion(docId: string, kind: 'manual' | 'restore', name?: string): VersionMeta | null {
    const m = this.ws().saveVersion(docId, kind, name ?? null)
    return m ? (JSON.parse(m) as VersionMeta) : null
  }

  renameVersion(id: string, name: string | null) {
    this.ws().renameVersion(id, name)
  }

  deleteVersion(id: string) {
    this.ws().deleteVersion(id)
  }

  exportFiles(): ExportedFile[] {
    const b = this.ws().exportWorkspace()
    const files: ExportedFile[] = b.files.map((f) => ({ path: f.path, data: new Uint8Array(f.data) }))
    for (const a of b.assets) {
      const blob = this.ws().getBlob(a.blobId)
      if (blob) files.push({ path: a.path, data: new Uint8Array(blob.data) })
    }
    return files
  }

  /** 匯出到 `dir/<workspace 名稱>`（名稱重複時加上編號），回傳實際的資料夾。 */
  exportTo(dir: string): { location: string; files: number } {
    const name = (this.listWorkspaces().find((w) => w.id === this.current?.id)?.name ?? 'share-doc').replace(/[\\/:*?"<>|]/g, '_')
    let target = join(dir, name)
    for (let i = 2; existsSync(target); i++) target = join(dir, `${name} (${i})`)
    const files = this.exportFiles()
    for (const f of files) {
      const p = join(target, ...f.path.split('/'))
      if (!p.startsWith(target + sep)) throw new Error(`不合法的路徑：${f.path}`)
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, f.data)
    }
    return { location: target, files: files.length }
  }

  /** 讀出資料夾裡的所有檔案（略過 .git、node_modules；總量上限 1GB）。 */
  static readDir(dir: string): ExportedFile[] {
    // 選的是 zip 檔（macOS 可以直接選 Notion 的匯出）：解開，去掉共同的最上層資料夾
    if (statSync(dir).isFile()) {
      if (statSync(dir).size > 1024 ** 3) throw new Error('檔案太大（超過 1GB）')
      return stripCommonRoot(expandZips([{ path: basename(dir), data: new Uint8Array(readFileSync(dir)) }], (data) => unzipSync(data)))
    }
    const out: ExportedFile[] = []
    let total = 0
    const walk = (d: string) => {
      for (const name of readdirSync(d)) {
        if (name === '.git' || name === 'node_modules' || name === '.DS_Store') continue
        const p = join(d, name)
        const st = statSync(p)
        if (st.isDirectory()) walk(p)
        else if (st.isFile()) {
          total += st.size
          if (total > 1024 ** 3) throw new Error('資料夾太大（超過 1GB）')
          out.push({ path: relative(dir, p).split(sep).join('/'), data: new Uint8Array(readFileSync(p)) })
        }
      }
    }
    walk(dir)
    // Notion 的大型匯出：外層 zip 解開後是一個個 Part-N.zip
    return expandZips(out, (data) => unzipSync(data))
  }

  /** 匯入成新的 workspace，並打開它。 */
  importFiles(name: string, files: ExportedFile[]): { workspace: WorkspaceInfo; report: ImportReport } {
    const workspace = this.createWorkspace(name)
    this.openWorkspace(workspace.id)
    const report = JSON.parse(
      this.ws().importFiles(files.map((f) => ({ path: f.path, data: Buffer.from(f.data.buffer, f.data.byteOffset, f.data.byteLength) }))),
    ) as ImportReport
    return { workspace, report }
  }

  static folderName(dir: string) {
    return basename(dir).replace(/\.zip$/i, '')
  }

  /** 之後的同步或匯入用：通知 UI 有外部 update。 */
  onUpdate(cb: (docId: string, update: Uint8Array) => void) {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  emitUpdate(docId: string, update: Uint8Array) {
    for (const l of this.listeners) l(docId, update)
  }
}
