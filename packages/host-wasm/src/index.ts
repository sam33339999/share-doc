// Web 版的 Host：Rust core 編成 wasm（文件正本在記憶體），資料存在 IndexedDB。
import { fetchSnapshot, GitHubExporter, parseRepo } from '@share-doc/github-bridge'
import {
  BlobSync, convertToE2ee, E2eeAccounts, E2eeSession, moveToRelay, RelayAccounts, SyncClient, withTimeout,
  type AccountKeyStore, type BlobCipher, type E2eeCrypto, type E2eeEngine, type SyncEngine, type SyncReceived,
} from '@share-doc/sync-client'
import {
  aiConnectionInfo, aiKeyName, decodeAiConnection, nextAiConnection, performAiRequest, performAiStream, BLOB_GC_FIRST_DELAY_MS, BLOB_GC_INTERVAL_MS, BLOB_GRACE_MS, SEARCH_SAVE_INTERVAL_MS, blobStatusOf, clockNow, expandZips, parseRoute, stripCommonRoot, planBlobGc, relayOrigin, validateSyncConfig, type BlobGcReport, type GitHubLink, type SyncConfig, type SyncStatus, type Blob, type BlobRef, type ExportedFile, type FormulaCheck, type GifInfo, type GifThumbsMeta, type Host, type ImportReport,
  type Backlink, type OpenTask, type CardPage, type RelayResult, type RelaySharedNode, type SearchHit, type Version, type VersionMeta, type ViewResult, type WorkspaceInfo,
} from '@share-doc/host-api'
import init, {
  cryptoDeviceCode, cryptoFingerprint, cryptoNewAccount, cryptoNewDeviceRequest, cryptoNewLinkKey, cryptoOpenDeviceApproval, cryptoRewrapLinkItems, e2eeOpenGuestUpload, e2eeSealGuestUpload, cryptoNewWorkspaceKey, cryptoPublicOf, cryptoRestoreAccount, cryptoWrapKey, e2eeBlobRelayIdWith, e2eeSealBlobDataWith, e2eeSealSnapshot,
  blobIdsIn, historyPrunePlan, isValidDocId, planImport, WasmWorkspace,
} from '../pkg/sd_bindings_wasm.js'
import { done, openDb, req } from './idb'
import { webCryptoKeyStore } from './keys'

export { memoryKeyStore } from './keys'

/** E2EE 的金鑰函式（Rust，wasm）。 */
const wasmCrypto: E2eeCrypto = {
  newAccount: () => JSON.parse(cryptoNewAccount()),
  restoreAccount: (backup, code) => cryptoRestoreAccount(backup, code) as [string, string],
  publicOf: (secret) => cryptoPublicOf(secret),
  fingerprint: (pub) => cryptoFingerprint(pub),
  newWorkspaceKey: () => cryptoNewWorkspaceKey(),
  wrapKey: (pub, key) => cryptoWrapKey(pub, key),
  sealSnapshot: (room, me, account, wk, doc, state) => e2eeSealSnapshot(room, me, account, wk, doc, state),
  blobRelayIdWith: (wk, id) => e2eeBlobRelayIdWith(wk, id),
  sealBlobDataWith: (wk, id, data) => e2eeSealBlobDataWith(wk, id, data),
  newDeviceRequest: () => cryptoNewDeviceRequest() as [string, string, string],
  deviceCode: (pub) => cryptoDeviceCode(pub),
  openDeviceApproval: (secret, sealed) => cryptoOpenDeviceApproval(secret, sealed),
  newLinkKey: () => cryptoNewLinkKey() as [string, string],
  rewrapLinkItems: (fragment, items, target) => cryptoRewrapLinkItems(fragment, items, target),
  sealGuestUpload: (inbox, id, data) => {
    const [relay, record, sealed] = e2eeSealGuestUpload(inbox, id, data) as [string, string, Uint8Array]
    return { relay, record, sealed }
  },
  openGuestUpload: (record, sealed) => e2eeOpenGuestUpload(record, sealed),
}

/** 跟 Rust 端（crates/core/src/workspace.rs）一致：累積多少筆 update 後合併成快照。 */
const COMPACT_THRESHOLD = 200

interface UpdateRow {
  seq?: number
  docId: string
  data: Uint8Array
}

let wasmReady: Promise<unknown> | null = null
const ensureWasm = () => (wasmReady ??= init())

async function sha256Hex(data: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', data as BufferSource)
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

const newestFirst = (a: VersionMeta, b: VersionMeta) => b.time - a.time || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
const versionMeta = ({ text: _text, ...meta }: Version): VersionMeta => meta
/** 跟 Rust 的 history::clean_name 一樣：去掉前後空白，空的當成沒有名字，最長 200 字。 */
const cleanVersionName = (name: string | null) => {
  const n = name?.trim()
  return n ? [...n].slice(0, 200).join('') : null
}

class OpenWorkspace {
  private counts = new Map<string, number>()
  private constructor(readonly id: string, readonly db: IDBDatabase, readonly ws: WasmWorkspace) {}

  static async open(prefix: string, id: string) {
    await ensureWasm()
    // 版本 1：snapshots、updates、blobs；版本 2：加上 blobOrphans（沒人用的 blob 從什麼時候開始沒人用）；
    // 版本 3：加上 meta（E2EE 的同步狀態）；版本 4：加上 versions（版本歷史，見 crates/core/src/history.rs）
    const db = await openDb(`${prefix}-ws-${id}`, 4, (db) => {
      if (!db.objectStoreNames.contains('snapshots')) {
        db.createObjectStore('snapshots', { keyPath: 'docId' })
        const u = db.createObjectStore('updates', { keyPath: 'seq', autoIncrement: true })
        u.createIndex('docId', 'docId')
        db.createObjectStore('blobs', { keyPath: 'id' })
      }
      if (!db.objectStoreNames.contains('blobOrphans')) db.createObjectStore('blobOrphans', { keyPath: 'id' })
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta')
      if (!db.objectStoreNames.contains('versions')) db.createObjectStore('versions', { keyPath: 'id' }).createIndex('docId', 'docId')
    })
    const w = new OpenWorkspace(id, db, new WasmWorkspace())
    await w.hydrateAll()
    const meta = db.transaction('meta', 'readonly').objectStore('meta')
    const [e2eeState, searchIndex] = (await Promise.all([req(meta.get('e2ee-state')), req(meta.get('search-index'))])) as (Uint8Array | undefined)[]
    w.e2eeState = e2eeState ?? null
    // 上次存的搜尋索引：第一次搜尋時只重建之後改過的文件（見 crates/core/src/search.rs）
    if (searchIndex) w.ws.searchIndexRestore(searchIndex)
    return w
  }

  private closed = false

  /** 搜尋索引有變的話存進 IndexedDB。同一個工作區開在好幾個分頁時誰存都可以：每份存下來的索引自己是一致的。 */
  async saveSearchIndex() {
    if (this.closed) return
    let data: Uint8Array | undefined
    try {
      data = this.ws.searchIndexSnapshot()
    } catch (e) {
      console.warn('[search] 整理索引失敗', e)
      return
    }
    if (!data) return
    const tx = this.db.transaction('meta', 'readwrite')
    tx.objectStore('meta').put(data, 'search-index')
    await done(tx).catch((e) => console.warn('[search] 存索引失敗', e))
  }

  /** E2EE 的同步狀態（開啟時從 IndexedDB 讀進來，有變就寫回去）。 */
  e2eeState: Uint8Array | null = null

  saveE2eeState(state: Uint8Array) {
    this.e2eeState = state
    const tx = this.db.transaction('meta', 'readwrite')
    tx.objectStore('meta').put(new Uint8Array(state), 'e2ee-state')
    done(tx).catch((e) => console.warn('[e2ee] 存同步狀態失敗', e))
  }

  clearE2eeState() {
    this.e2eeState = null
    const tx = this.db.transaction('meta', 'readwrite')
    tx.objectStore('meta').delete('e2ee-state')
    done(tx).catch(() => {})
  }

  e2eeEngine(): E2eeEngine {
    const ws = this.ws
    return {
      start: (room, me, account, state, keys) => ws.e2eeStart(room, me, account, state, keys),
      stop: () => ws.e2eeStop(),
      pull: () => ws.e2eePull(),
      takeState: () => ws.e2eeTakeState() ?? null,
      generations: () => [...ws.e2eeGenerations()],
      workspaceKey: (g) => ws.e2eeWorkspaceKey(g) ?? null,
      blobRelayId: (id) => ws.e2eeBlobRelayId(id),
      sealBlob: (id, data) => ws.e2eeSealBlob(id, data),
      openBlob: (id, sealed) => ws.e2eeOpenBlob(id, sealed),
      refreshKeys: (keys) => ws.e2eeRefreshKeys(keys),
      index: () => ws.e2eeIndex(),
      guestWraps: (guests) => ws.e2eeGuestWraps(guests),
      openMeta: (doc, meta) => ws.e2eeOpenMeta(doc, meta),
      inboxPublic: () => ws.e2eeInboxPublic(),
      openInbox: (g, record) => ws.e2eeOpenInbox(g, record),
    }
  }

  private async hydrateAll() {
    const tx = this.db.transaction(['snapshots', 'updates'], 'readonly')
    const snaps = (await req(tx.objectStore('snapshots').getAll())) as { docId: string; data: Uint8Array }[]
    const updates = (await req(tx.objectStore('updates').getAll())) as UpdateRow[]
    const chunks = new Map<string, Uint8Array[]>()
    for (const s of snaps) chunks.set(s.docId, [s.data])
    for (const u of updates) {
      const list = chunks.get(u.docId) ?? []
      list.push(u.data)
      chunks.set(u.docId, list)
      this.counts.set(u.docId, (this.counts.get(u.docId) ?? 0) + 1)
    }
    for (const [docId, list] of chunks) this.ws.hydrate(docId, list)
  }

  loadDoc(docId: string): Uint8Array {
    if (!isValidDocId(docId)) throw new Error(`無效的參數：doc id: ${docId}`)
    return this.ws.loadDoc(docId)
  }

  async pushUpdate(docId: string, update: Uint8Array) {
    this.ws.applyUpdate(docId, update) // 不合法的 update 會在這裡丟出錯誤，不會寫進 IndexedDB
    await this.persist(docId, update)
  }

  /** 把已經套用到 wasm 正本的 update 寫進 IndexedDB（本地修改，或同步收到的遠端修改）。 */
  async persist(docId: string, update: Uint8Array) {
    const tx = this.db.transaction('updates', 'readwrite')
    tx.objectStore('updates').add({ docId, data: new Uint8Array(update) } satisfies UpdateRow)
    await done(tx)
    const n = (this.counts.get(docId) ?? 0) + 1
    this.counts.set(docId, n)
    if (n >= COMPACT_THRESHOLD) await this.compact(docId)
    await this.flushVersions()
  }

  // ── 版本歷史：wasm 決定什麼時候存（規則跟桌面版一樣），存在 IndexedDB 的 versions ──

  /** 把 wasm 新存的版本寫進 IndexedDB：跟那份文件最新的版本一樣就不存（手動存的除外），存完套用保留規則。回傳存了哪些。 */
  async flushVersions(): Promise<Set<string>> {
    const fresh = JSON.parse(this.ws.takeNewVersions()) as Version[]
    const saved = new Set<string>()
    if (!fresh.length) return saved
    const tx = this.db.transaction('versions', 'readwrite')
    const store = tx.objectStore('versions')
    for (const v of fresh) {
      const rows = ((await req(store.index('docId').getAll(v.docId))) as Version[]).sort(newestFirst)
      if (v.kind !== 'manual' && rows[0]?.text === v.text) continue
      store.put(v)
      saved.add(v.id)
      const drop = historyPrunePlan(JSON.stringify([v, ...rows].map(versionMeta)), Date.now())
      for (const id of drop) store.delete(id)
    }
    await done(tx)
    return saved
  }

  async listVersions(docId: string): Promise<VersionMeta[]> {
    const tx = this.db.transaction('versions', 'readonly')
    const rows = (await req(tx.objectStore('versions').index('docId').getAll(docId))) as Version[]
    return rows.sort(newestFirst).map(versionMeta)
  }

  async getVersion(id: string): Promise<Version | null> {
    const tx = this.db.transaction('versions', 'readonly')
    return ((await req(tx.objectStore('versions').get(id))) as Version | undefined) ?? null
  }

  async saveVersion(docId: string, kind: 'manual' | 'restore', name?: string): Promise<VersionMeta | null> {
    const json = this.ws.saveVersion(docId, kind, name ?? undefined)
    const saved = await this.flushVersions()
    const meta = json ? (JSON.parse(json) as VersionMeta) : null
    return meta && saved.has(meta.id) ? meta : null
  }

  async renameVersion(id: string, name: string | null) {
    const tx = this.db.transaction('versions', 'readwrite')
    const store = tx.objectStore('versions')
    const v = (await req(store.get(id))) as Version | undefined
    if (v) store.put({ ...v, name: cleanVersionName(name) })
    await done(tx)
  }

  async deleteVersion(id: string) {
    const tx = this.db.transaction('versions', 'readwrite')
    tx.objectStore('versions').delete(id)
    await done(tx)
  }

  /** 版本歷史用到的 blob（舊版本的圖片也算有人用，還原後才不會缺圖）。 */
  private async versionBlobs(): Promise<string[]> {
    const tx = this.db.transaction('versions', 'readonly')
    const rows = (await req(tx.objectStore('versions').getAll())) as Version[]
    return rows.flatMap((v) => blobIdsIn(v.text))
  }

  /** 把某份文件的 update 合併成快照（同一個 transaction 裡寫快照、刪 update）。 */
  async compact(docId: string) {
    // 同一個工作區可能開在好幾個分頁：別的分頁剛寫進去、這個分頁還沒收到廣播的 update 也要算進快照，
    // 所以在同一個 transaction 裡先把所有 update 套用到這裡的正本，再寫快照、刪 update（IndexedDB 的 readwrite transaction 會排隊，不會插隊）
    const tx = this.db.transaction(['snapshots', 'updates'], 'readwrite')
    const idx = tx.objectStore('updates').index('docId')
    const rows = (await req(idx.getAll(docId))) as UpdateRow[]
    for (const r of rows) this.ws.applyUpdateQuiet(docId, r.data) // 都已經套用過了（或是別的分頁的修改），不算新的編輯
    tx.objectStore('snapshots').put({ docId, data: this.ws.loadDoc(docId) })
    for (const r of rows) tx.objectStore('updates').delete(r.seq!)
    await done(tx)
    this.counts.set(docId, 0)
  }

  async putBlob(data: Uint8Array, mime: string): Promise<BlobRef> {
    const id = await sha256Hex(data)
    const tx = this.db.transaction('blobs', 'readwrite')
    const store = tx.objectStore('blobs')
    if (!(await req(store.getKey(id)))) store.put({ id, mime, data: new Uint8Array(data) })
    await done(tx)
    return { id, mime, size: data.byteLength }
  }

  /** 本地沒有的 blob 從哪裡下載（同步中時由 Host 設定）。 */
  fetchMissing: ((id: string) => Promise<Blob | null>) | null = null

  async getLocalBlob(id: string): Promise<Blob | null> {
    if (!/^[0-9a-f]{64}$/.test(id)) throw new Error(`無效的參數：blob id: ${id}`)
    const tx = this.db.transaction('blobs', 'readonly')
    const row = (await req(tx.objectStore('blobs').get(id))) as { mime: string; data: Uint8Array } | undefined
    return row ? { mime: row.mime, data: row.data } : null
  }

  /** 本地沒有的話，同步中就去 Relay 下載。 */
  async getBlob(id: string): Promise<Blob | null> {
    return (await this.getLocalBlob(id)) ?? (this.fetchMissing ? this.fetchMissing(id).catch(() => null) : null)
  }

  async listBlobs(): Promise<string[]> {
    const tx = this.db.transaction('blobs', 'readonly')
    return (await req(tx.objectStore('blobs').getAllKeys())) as string[]
  }

  /** 文件還用得到的 blob；還沒有檔案樹時是 undefined（見 crates/core/src/gc.rs）。 */
  referencedBlobs(): string[] | undefined {
    return this.ws.referencedBlobs() as string[] | undefined
  }

  /** 沒人用的 blob 和「從什麼時候開始沒人用」。 */
  private async blobOrphans(): Promise<Map<string, number>> {
    const tx = this.db.transaction('blobOrphans', 'readonly')
    const rows = (await req(tx.objectStore('blobOrphans').getAll())) as { id: string; since: number }[]
    return new Map(rows.map((r) => [r.id, r.since]))
  }

  /** 清掉沒人用的 blob：規則跟桌面版、Relay 一樣（Rust 的 Workspace::gc_blobs），記錄存在 IndexedDB。 */
  async collectUnusedBlobs(now: number, graceMs: number): Promise<BlobGcReport> {
    const used = this.referencedBlobs()
    if (!used) return { used: 0, pending: 0, deleted: [], freed: 0 }
    const plan = planBlobGc(await this.listBlobs(), new Set([...used, ...(await this.versionBlobs())]), await this.blobOrphans(), now, graceMs)
    const tx = this.db.transaction(['blobs', 'blobOrphans'], 'readwrite')
    const blobs = tx.objectStore('blobs')
    const orphans = tx.objectStore('blobOrphans')
    let freed = 0
    for (const id of plan.mark) orphans.put({ id, since: now })
    for (const id of plan.unmark) orphans.delete(id)
    for (const id of plan.remove) {
      const row = (await req(blobs.get(id))) as { data: Uint8Array } | undefined
      freed += row?.data.byteLength ?? 0
      blobs.delete(id)
      orphans.delete(id)
    }
    await done(tx)
    return { used: plan.used, pending: plan.pending, deleted: plan.remove, freed }
  }

  /** 給 BlobSync 用：存進 IndexedDB，內容雜湊要等於 id。 */
  blobStore() {
    return {
      list: () => this.listBlobs(),
      get: (id: string) => this.getLocalBlob(id),
      put: async (id: string, mime: string, data: Uint8Array) => {
        if ((await this.putBlob(data, mime)).id !== id) throw new Error(`blob 內容跟 ID 不符：${id}`)
      },
      referenced: () => this.referencedBlobs() ?? [],
      unused: async () => [...(await this.blobOrphans()).keys()],
    }
  }

  queryView(dbId: string, viewId: string): ViewResult {
    const { nowMs, tzOffsetMin } = clockNow()
    return JSON.parse(this.ws.queryView(dbId, viewId, nowMs, tzOffsetMin)) as ViewResult
  }

  checkFormula(dbId: string, expression: string): FormulaCheck {
    return JSON.parse(this.ws.checkFormula(dbId, expression)) as FormulaCheck
  }

  /** Web 版的 blob 在 IndexedDB；第一次用到某個 GIF 時，先把內容交給 wasm 解碼。 */
  private async ensureGif(blobId: string) {
    if (this.ws.gifCached(blobId)) return
    const blob = await this.getBlob(blobId)
    if (!blob) throw new Error(`找不到：blob ${blobId}`)
    this.ws.gifLoad(blobId, blob.data)
  }

  async gifInfo(blobId: string): Promise<GifInfo> {
    await this.ensureGif(blobId)
    return JSON.parse(this.ws.gifInfo(blobId)) as GifInfo
  }

  async gifFrame(blobId: string, index: number): Promise<Uint8Array> {
    await this.ensureGif(blobId)
    return this.ws.gifFrame(blobId, index)
  }

  async gifThumbnails(blobId: string, max: number, height: number): Promise<{ meta: GifThumbsMeta; data: Uint8Array }> {
    await this.ensureGif(blobId)
    const [meta, data] = this.ws.gifThumbnails(blobId, max, height) as [string, Uint8Array]
    return { meta: JSON.parse(meta) as GifThumbsMeta, data }
  }

  search(query: string, limit = 50): SearchHit[] {
    return JSON.parse(this.ws.search(query, limit)) as SearchHit[]
  }

  backlinks(title: string): Backlink[] {
    return JSON.parse(this.ws.backlinks(title)) as Backlink[]
  }

  cardPages(limit = 2000): CardPage[] {
    return JSON.parse(this.ws.cardPages(limit)) as CardPage[]
  }

  openTasks(limit = 500): OpenTask[] {
    return JSON.parse(this.ws.openTasks(limit)) as OpenTask[]
  }

  async exportFiles(): Promise<ExportedFile[]> {
    // 副檔名需要 MIME：先從 IndexedDB 讀出所有 blob 的 MIME
    const mimes: Record<string, string> = {}
    const tx = this.db.transaction('blobs', 'readonly')
    await new Promise<void>((resolve, reject) => {
      const cur = tx.objectStore('blobs').openCursor()
      cur.onsuccess = () => {
        const c = cur.result
        if (!c) return resolve()
        const v = c.value as { id: string; mime: string }
        mimes[v.id] = v.mime
        c.continue()
      }
      cur.onerror = () => reject(cur.error)
    })
    const [files, assets] = this.ws.exportWorkspace(JSON.stringify(mimes)) as [[string, Uint8Array][], [string, string][]]
    const out: ExportedFile[] = files.map(([path, data]) => ({ path, data }))
    for (const [id, path] of assets) {
      const b = await this.getBlob(id)
      if (b) out.push({ path, data: b.data })
    }
    return out
  }

  close() {
    // 關掉之前先存索引（transaction 已經開了，db.close() 會等它寫完）
    void this.saveSearchIndex()
    this.closed = true
    this.db.close()
    this.ws.free()
  }

  /** 給 SyncClient 用：協定處理在 wasm（sd-core::sync）。 */
  syncEngine(): SyncEngine {
    const ws = this.ws
    return {
      hello: (room, client) => ws.syncHello(room, client),
      auth: (token) => ws.syncAuth(token),
      manifest: () => ws.syncManifest(),
      encodeUpdate: (docId, update) => ws.syncEncodeUpdate(docId, update) ?? null,
      encodeAwareness: (payload) => ws.syncEncodeAwareness(payload),
      disconnected: () => ws.syncDisconnected(),
      receive(data) {
        const r = ws.syncReceive(data) as {
          kind: string
          version?: number
          code?: string
          message?: string
          payload?: Uint8Array
          replies: Uint8Array[]
          applied: [string, Uint8Array][]
          role?: string
          docs?: [string, string][]
          generation?: number
        }
        if (r.kind === 'welcome') return { kind: 'welcome', version: r.version ?? 0 }
        if (r.kind === 'mode') return { kind: 'mode', generation: r.generation ?? 0 }
        if (r.kind === 'error') return { kind: 'error', code: r.code ?? '', message: r.message ?? '' }
        if (r.kind === 'awareness') return { kind: 'awareness', payload: r.payload ?? new Uint8Array() }
        if (r.kind === 'access') return { kind: 'access', role: r.role ?? '', docs: r.docs ?? [] }
        return { kind: 'sync', replies: r.replies, applied: r.applied.map(([docId, update]) => ({ docId, update })) } satisfies SyncReceived
      },
    }
  }
}

function pickZip(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.zip,application/zip'
    input.style.display = 'none'
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      resolve(input.files?.[0] ?? null)
      input.remove()
    }
    input.addEventListener('change', finish)
    // 有些瀏覽器（例如 Firefox 搭配自動化工具）會在 change 之前先送出 cancel；稍等一下再確認是否真的沒選檔案。
    input.addEventListener('cancel', () => setTimeout(finish, 1000))
    document.body.appendChild(input)
    input.click()
  })
}

export interface WasmHostOptions {
  /** IndexedDB 資料庫名稱前綴（測試時用來隔離）。 */
  prefix?: string
  /** GitHub API 的位址（測試時換成假的伺服器）。 */
  githubApi?: string
  /** Relay 登入 token 的儲存（預設 localStorage；Node 裡的測試沒有 localStorage，用記憶體）。 */
  tokens?: { get(origin: string): string | null; set(origin: string, token: string | null): void }
  /** E2EE 帳號私鑰的儲存（預設 WebCrypto 加密後放 IndexedDB；測試用 memoryKeyStore）。 */
  keys?: AccountKeyStore
}

export function createWasmHost(opts: WasmHostOptions = {}): Host {
  const prefix = opts.prefix ?? 'share-doc'
  let registry: Promise<IDBDatabase> | null = null
  const reg = () =>
    (registry ??= openDb(prefix, 1, (db) => {
      db.createObjectStore('workspaces', { keyPath: 'id' })
    }))
  let current: OpenWorkspace | null = null
  let opening: Promise<OpenWorkspace> | null = null
  // 同步
  let sync: SyncClient | null = null
  let blobs: BlobSync | null = null
  let syncState: SyncStatus = { state: 'off' }
  const statusListeners = new Set<(s: SyncStatus) => void>()
  const awarenessListeners = new Set<(payload: Uint8Array) => void>()
  const docSubs = new Map<string, Set<(u: Uint8Array) => void>>()
  // Relay 的帳號：token 存在 localStorage（瀏覽器沒有系統鑰匙圈），依 Relay 的位址分開
  const accounts = new RelayAccounts(
    opts.tokens ?? {
      get: (origin) => localStorage.getItem(`${prefix}:relay-token:${origin}`),
      set: (origin, token) => (token ? localStorage.setItem(`${prefix}:relay-token:${origin}`, token) : localStorage.removeItem(`${prefix}:relay-token:${origin}`)),
    },
  )
  // 登入、登出這台 Relay：目前的工作區用新的 token 重新連線
  accounts.onChange((origin) => {
    void (async () => {
      if (!current) return
      const w = current
      const config = (await listWorkspaces()).find((x) => x.id === w.id)?.sync
      if (config && relayOrigin(config.url) === origin && current === w) {
        stopSync()
        startSync(w, config)
      }
    })()
  })
  /** 測試（沒有 localStorage）時待處理的分享連結放這裡。 */
  const memLinks = new Map<string, string>()
  // 機密（E2EE 私鑰、AI 的 API key）：WebCrypto 加密後放 IndexedDB
  const keys = opts.keys ?? webCryptoKeyStore(prefix)
  const e2eeAccounts = new E2eeAccounts(accounts, wasmCrypto, keys)
  let e2ee: E2eeSession | null = null
  let persistTimer: ReturnType<typeof setTimeout> | null = null
  const persistE2ee = () => {
    if (persistTimer) clearTimeout(persistTimer)
    persistTimer = null
    try {
      e2ee?.persist()
    } catch (e) {
      console.warn('[e2ee] 存同步狀態失敗', e)
    }
  }
  const schedulePersist = () => {
    if (!persistTimer && e2ee) persistTimer = setTimeout(persistE2ee, 1000)
  }
  // GitHub：設定存在工作區清單，token 存在 localStorage（瀏覽器沒有系統鑰匙圈）
  let github: GitHubExporter | null = null
  // 搜尋索引：定期存，分頁關掉或切到背景時也存
  const searchSaveTimer = setInterval(() => void current?.saveSearchIndex(), SEARCH_SAVE_INTERVAL_MS)
  if (typeof addEventListener === 'function') {
    addEventListener('pagehide', () => void current?.saveSearchIndex())
    addEventListener('visibilitychange', () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') void current?.saveSearchIndex()
    })
  }
  ;(searchSaveTimer as { unref?: () => void }).unref?.() // 測試在 Node 上跑時不要卡住結束
  // 定期清掉沒人用的 blob
  let gcTimer: ReturnType<typeof setTimeout> | null = null
  const scheduleGc = (w: OpenWorkspace, delay: number) => {
    gcTimer = setTimeout(() => {
      if (current !== w || !isLeader()) return
      w.collectUnusedBlobs(Date.now(), BLOB_GRACE_MS)
        .then((r) => {
          if (r.deleted.length) console.info(`[blob] 清掉 ${r.deleted.length} 個沒人用的檔案（${(r.freed / 1048576).toFixed(1)} MB）`)
          // E2EE：Relay 看不到誰在用，可以編輯的人清掉本地的同時也刪 Relay 上的
          if (r.deleted.length && syncState.e2ee && (syncState.role === 'owner' || syncState.role === 'editor')) return blobs?.deleteRemote(r.deleted)
        })
        .catch((e) => console.warn('[blob] 清理失敗', e))
        .finally(() => current === w && scheduleGc(w, BLOB_GC_INTERVAL_MS))
    }, delay)
  }
  const updateInfo = async (id: string, f: (w: WorkspaceInfo) => void) => {
    const tx = (await reg()).transaction('workspaces', 'readwrite')
    const store = tx.objectStore('workspaces')
    const info = (await req(store.get(id))) as WorkspaceInfo | undefined
    if (!info) throw new Error(`找不到 workspace：${id}`)
    f(info)
    store.put(info)
    await done(tx)
  }
  const createGitHub = (id: string) => {
    const tokenKey = `${prefix}:github-token:${id}`
    return new GitHubExporter(
      {
        getLink: async () => (await listWorkspaces()).find((w) => w.id === id)?.github ?? null,
        setLink: (link) =>
          updateInfo(id, (w) => {
            if (link) w.github = JSON.parse(JSON.stringify(link)) as GitHubLink
            else delete w.github
          }),
        getToken: () => localStorage.getItem(tokenKey),
        setToken: (token) => (token ? localStorage.setItem(tokenKey, token) : localStorage.removeItem(tokenKey)),
        exportFiles: async () => (await ws()).exportFiles(),
      },
      { api: opts.githubApi },
    )
  }
  const gh = () => {
    if (!github) throw new Error('尚未打開任何 workspace')
    return github
  }
  const setSyncState = (s: SyncStatus) => {
    syncState = s
    for (const l of statusListeners) l(s)
  }

  // ── 同一個工作區開在好幾個分頁（同一個瀏覽器、同一份 IndexedDB） ──
  // 每個分頁有自己的 wasm 正本：寫進 IndexedDB 的 update 用 BroadcastChannel 告訴其他分頁。
  // 只有一個分頁（拿到 Web Lock 的「領頭」分頁）連 Relay；其他分頁的修改、游標、圖片交給它，
  // 它把遠端的修改、同步狀態、別人的游標廣播出去。領頭的分頁關掉時，下一個分頁接手。
  type TabMsg =
    | { t: 'update'; docId: string; update: Uint8Array; kind: 'local' | 'remote' }
    | { t: 'status'; status: SyncStatus }
    | { t: 'hello' }
    | { t: 'aw-out'; payload: Uint8Array }
    | { t: 'aw-in'; payload: Uint8Array }
    | { t: 'blob-up'; id: string; mime: string }
    | { t: 'blob-fetch'; id: string; req: string }
    | { t: 'config' }
    | { t: 'rpc'; method: 'relaySharedNodes' | 'e2eeLinkKey'; args: unknown[]; req: string }
    | { t: 'reply'; req: string; value: unknown }
  interface Tabs {
    id: string
    channel: BroadcastChannel | null
    leader: boolean
    release: () => void
    waiting: Map<string, (v: unknown) => void>
  }
  let tabs: Tabs | null = null
  const isLeader = () => tabs?.leader !== false
  const post = (m: TabMsg) => tabs?.channel?.postMessage(m)
  /** 問領頭的分頁（10 秒沒回就當作 undefined）。 */
  type Ask = { t: 'blob-fetch'; id: string } | { t: 'rpc'; method: 'relaySharedNodes' | 'e2eeLinkKey'; args: unknown[] }
  const ask = (m: Ask): Promise<unknown> => {
    const t = tabs
    if (!t?.channel) return Promise.resolve(undefined)
    const req = crypto.randomUUID()
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        t.waiting.delete(req)
        resolve(undefined)
      }, 10_000)
      t.waiting.set(req, (v) => {
        clearTimeout(timer)
        resolve(v)
      })
      t.channel!.postMessage({ ...m, req } as TabMsg)
    })
  }
  const onTabMessage = async (w: OpenWorkspace, m: TabMsg) => {
    switch (m.t) {
      case 'update':
        try {
          w.ws.applyUpdateQuiet(m.docId, m.update) // 別的分頁已經寫進 IndexedDB 了，版本也由那個分頁存
        } catch (e) {
          console.warn('[tabs] 套用別的分頁的修改失敗', e)
          return
        }
        docSubs.get(m.docId)?.forEach((cb) => cb(m.update))
        if (isLeader() && m.kind === 'local') {
          sync?.pushLocal(m.docId, m.update)
          if (syncState.e2ee) e2ee?.touched()
          github?.schedule()
        }
        return
      case 'status':
        if (!isLeader()) setSyncState(m.status)
        return
      case 'hello':
        if (isLeader()) post({ t: 'status', status: syncState })
        return
      case 'aw-out':
        if (isLeader()) sync?.pushAwareness(m.payload)
        return
      case 'aw-in':
        if (!isLeader()) for (const l of awarenessListeners) l(m.payload)
        return
      case 'blob-up': {
        if (!isLeader() || !blobs || syncState.state !== 'online') return
        const b = await w.getLocalBlob(m.id)
        if (!b) return
        const up = syncState.e2ee && syncState.guest && e2ee ? e2ee.guestUpload(m.id, b.mime, b.data) : blobs.upload(m.id, b.mime, b.data)
        await up.catch((e) => console.warn('[blob] 上傳失敗，稍後補傳', e))
        return
      }
      case 'blob-fetch': {
        if (!isLeader()) return
        const ok = blobs ? await blobs.download(m.id).then((b) => !!b, () => false) : false
        post({ t: 'reply', req: m.req, value: ok })
        return
      }
      case 'config':
        if (isLeader()) {
          stopSync()
          startSync(w, (await listWorkspaces()).find((x) => x.id === w.id)?.sync)
        }
        return
      case 'rpc': {
        if (!isLeader()) return
        const value = m.method === 'relaySharedNodes' ? await host.relaySharedNodes() : await host.e2eeLinkKey(m.args[0] as string)
        post({ t: 'reply', req: m.req, value })
        return
      }
      case 'reply':
        tabs?.waiting.get(m.req)?.(m.value)
        tabs?.waiting.delete(m.req)
    }
  }
  /** 打開工作區之前先開頻道（打開期間別的分頁寫的 update 先收著，打開後再套用），再搶領頭。 */
  const joinTabs = (id: string) => {
    const t: Tabs = { id, channel: null, leader: true, release: () => {}, waiting: new Map() }
    const early: TabMsg[] = []
    let ready: OpenWorkspace | null = null
    if (typeof BroadcastChannel !== 'undefined') {
      t.channel = new BroadcastChannel(`${prefix}-ws-${id}`)
      t.channel.onmessage = (ev: MessageEvent<TabMsg>) => {
        if (tabs !== t) return
        if (ready) void onTabMessage(ready, ev.data)
        else early.push(ev.data)
      }
    }
    tabs = t
    return {
      opened(w: OpenWorkspace) {
        ready = w
        for (const m of early.splice(0)) void onTabMessage(w, m)
        const locks = (globalThis.navigator as Navigator | undefined)?.locks
        if (!locks || !t.channel) return void becomeLeader(w, t)
        t.leader = false
        post({ t: 'hello' })
        void locks.request(`${prefix}-leader-${id}`, () => {
          if (tabs !== t) return
          becomeLeader(w, t)
          return new Promise<void>((resolve) => (t.release = resolve))
        })
      },
    }
  }
  const becomeLeader = (w: OpenWorkspace, t: Tabs) => {
    t.leader = true
    w.fetchMissing = null // 領頭的分頁自己下載（開始同步時設定）
    scheduleGc(w, BLOB_GC_FIRST_DELAY_MS)
    void listWorkspaces().then((all) => {
      if (tabs === t && current === w) startSync(w, all.find((x) => x.id === w.id)?.sync)
    })
  }
  const leaveTabs = () => {
    const t = tabs
    tabs = null
    if (!t) return
    t.channel?.close()
    t.release() // 讓下一個分頁接手
  }
  const stopSync = () => {
    if (!isLeader()) return // 跟著領頭的分頁的狀態
    persistE2ee()
    current?.ws.e2eeStop()
    e2ee?.dispose()
    e2ee = null
    sync?.stop()
    sync = null
    blobs?.dispose()
    blobs = null
    if (current) current.fetchMissing = null
    setSyncState({ state: 'off' })
  }
  const startSync = (w: OpenWorkspace, config: SyncConfig | undefined) => {
    if (!isLeader()) return void post({ t: 'config' }) // 只有領頭的分頁連 Relay
    if (!config) return
    const engine = w.e2eeEngine()
    const session = (e2ee = new E2eeSession({
      config,
      accounts,
      e2eeAccounts,
      engine,
      crypto: wasmCrypto,
      loadState: () => w.e2eeState,
      saveState: (state) => w.saveE2eeState(state),
      blobs: {
        downloadRaw: (id) => blobs?.downloadRaw(id) ?? Promise.resolve(null),
        uploadRaw: async (id, data) => blobs?.uploadRaw(id, data),
        deleteRaw: async (id) => blobs?.deleteRaw(id),
      },
      importBlob: async (id, mime, data) => {
        if ((await w.putBlob(data, mime)).id !== id) throw new Error(`訪客上傳的圖片內容跟 ID 不符：${id}`)
        await blobs?.upload(id, mime, data)
      },
      pendingLinks: {
        list: () => pendingLinks(config.url, config.room),
        done: (code) => setPendingLinks(config.url, config.room, pendingLinks(config.url, config.room).filter((l) => l.code !== code)),
      },
      // 訪客拿到新的文件金鑰：重新連線，Relay 會再送一次剛才解不開的內容
      onNewKeys: () =>
        setTimeout(() => {
          if (e2ee !== session || current !== w) return
          stopSync()
          startSync(w, config)
        }, 0),
    }))
    const cipher: BlobCipher = { relayId: (id) => engine.blobRelayId(id), seal: (id, d) => engine.sealBlob(id, d), open: (id, d) => engine.openBlob(id, d) }
    sync = new SyncClient({
      config,
      engine: w.syncEngine(),
      client: 'web',
      token: () => accounts.token(config.url),
      e2ee: () => session.start(),
      onActivity: schedulePersist,
      onApplied(docId, update) {
        void w
          .persist(docId, update)
          .then(() => post({ t: 'update', docId, update, kind: 'remote' }))
          .catch((e) => console.error('[sync] 寫入 IndexedDB 失敗', e))
        docSubs.get(docId)?.forEach((cb) => cb(update))
        github?.schedule()
        b.scheduleReconcile() // 別人可能貼了新圖片
      },
      onAwareness(payload) {
        for (const l of awarenessListeners) l(payload)
        post({ t: 'aw-in', payload })
      },
      onStatus(s) {
        setSyncState(s)
        post({ t: 'status', status: s })
        // 連上 Relay：補齊雙方缺的圖片
        if (s.state === 'online') b.reconcile().catch((e) => console.warn('[blob] 補齊失敗', e))
      },
    })
    const b = (blobs = new BlobSync(config, w.blobStore(), {
      token: () => accounts.token(config.url),
      cipher: () => (syncState.e2ee ? cipher : null),
      uploadUnmapped: (id, blob) => session.guestUpload(id, blob.mime, blob.data),
    }))
    w.fetchMissing = (id) => b.download(id)
    sync.start()
  }
  const ws = async () => {
    if (opening) await opening
    if (!current) throw new Error('尚未打開任何 workspace')
    return current
  }

  const listWorkspaces = async (): Promise<WorkspaceInfo[]> => {
    const tx = (await reg()).transaction('workspaces', 'readonly')
    const all = (await req(tx.objectStore('workspaces').getAll())) as WorkspaceInfo[]
    return all.sort((a, b) => a.createdAt - b.createdAt)
  }

  const createWorkspace = async (name: string) => {
    const info: WorkspaceInfo = { id: crypto.randomUUID(), name: name.trim() || '未命名', createdAt: Date.now() }
    const tx = (await reg()).transaction('workspaces', 'readwrite')
    tx.objectStore('workspaces').add(info)
    await done(tx)
    return info
  }
  const openWorkspace = async (id: string) => {
    if (current?.id === id) return
    if (!(await listWorkspaces()).some((w) => w.id === id)) throw new Error(`找不到 workspace：${id}`)
    stopSync()
    if (gcTimer) clearTimeout(gcTimer)
    gcTimer = null
    leaveTabs()
    setSyncState({ state: 'off' })
    current?.close()
    current = null
    const joined = joinTabs(id)
    opening = OpenWorkspace.open(prefix, id)
    try {
      current = await opening
    } finally {
      opening = null
    }
    const w = current
    // 不是領頭的分頁：本地沒有的圖片請領頭的分頁下載（存進共用的 IndexedDB）
    w.fetchMissing = async (blobId) => ((await ask({ t: 'blob-fetch', id: blobId })) ? w.getLocalBlob(blobId) : null)
    github?.dispose()
    github = createGitHub(id)
    joined.opened(w)
  }

  // 接受了帶金鑰的分享連結、還沒處理的（網址 #k= 後面的連結金鑰），依 Relay 和 room 存在 localStorage
  const linksKey = (url: string, room: string) => `${prefix}:e2ee-links:${relayOrigin(url)}:${room}`
  const pendingLinks = (url: string, room: string): { code: string; key: string }[] => {
    try {
      return JSON.parse((opts.tokens ? memLinks.get(linksKey(url, room)) : localStorage.getItem(linksKey(url, room))) ?? '[]') as { code: string; key: string }[]
    } catch {
      return []
    }
  }
  const setPendingLinks = (url: string, room: string, links: { code: string; key: string }[]) => {
    const k = linksKey(url, room)
    const v = links.length ? JSON.stringify(links) : null
    if (opts.tokens) {
      if (v) memLinks.set(k, v)
      else memLinks.delete(k)
    } else if (v) localStorage.setItem(k, v)
    else localStorage.removeItem(k)
  }
  /** 把錯誤變成 RelayResult（UI 顯示訊息）。 */
  const result = async <T>(f: () => Promise<T>): Promise<RelayResult<T>> => {
    try {
      return { ok: true, data: await f() }
    } catch (e) {
      return { ok: false, code: (e as { code?: string })?.code ?? 'e2ee', message: e instanceof Error ? e.message : String(e) }
    }
  }
  /** 金鑰設定好、還原了：目前的工作區如果同步到這台 Relay，重新連線。 */
  const restartSyncFor = async (url: string) => {
    if (!current) return
    const w = current
    const config = (await listWorkspaces()).find((x) => x.id === w.id)?.sync
    if (config && relayOrigin(config.url) === relayOrigin(url) && current === w) {
      stopSync()
      startSync(w, config)
    }
  }

  const host: Host = {
    platform: 'web',
    aiConnection: async (slot) => aiConnectionInfo(decodeAiConnection(await keys.get(aiKeyName(slot)))),
    aiSaveConnection: async (slot, baseUrl, key) => {
      const next = nextAiConnection(decodeAiConnection(await keys.get(aiKeyName(slot))), baseUrl, key)
      await keys.set(aiKeyName(slot), JSON.stringify(next))
      return aiConnectionInfo(next)!
    },
    aiForget: async (slot) => {
      await keys.set(aiKeyName(slot), null)
    },
    aiRequest: async (req) => performAiRequest(req, decodeAiConnection(await keys.get(aiKeyName(req.slot)))),
    aiStream: async (req, onChunk, signal) => performAiStream(req, decodeAiConnection(await keys.get(aiKeyName(req.slot))), onChunk, signal),
    openWindow: async (hash) => {
      if (!parseRoute(hash)) throw new Error(`不是路由：${hash}`)
      window.open(`${location.origin}${location.pathname}${location.search}${hash}`, '_blank', 'noopener')
    },
    async deleteWorkspace(id) {
      if (current?.id === id || opening) throw new Error('不能刪掉目前打開的工作區，請先切換到別的工作區')
      const tx = (await reg()).transaction('workspaces', 'readwrite')
      tx.objectStore('workspaces').delete(id)
      await done(tx)
      localStorage.removeItem(`${prefix}:github-token:${id}`)
      await new Promise<void>((resolve) => {
        const r = indexedDB.deleteDatabase(`${prefix}-ws-${id}`)
        // 別的分頁還開著：等它們關掉時瀏覽器才會真的刪，不用卡在這裡
        r.onsuccess = r.onerror = r.onblocked = () => resolve()
      })
    },
    async relayBackup() {
      const w = await ws()
      const info = (await listWorkspaces()).find((x) => x.id === w.id)
      const c = info?.sync
      if (!c) return { ok: false, code: 'not-synced', message: '這個工作區沒有同步到 Relay' }
      const r = await accounts.bytes(c.url, `/api/rooms/${encodeURIComponent(c.room)}/backup`)
      if (!r.ok) return r
      return { ok: true, data: { fileName: `${info.name}-${new Date().toISOString().slice(0, 10)}.sdbackup`, data: r.data } }
    },
    async relayMove(url, room) {
      const w = await ws()
      const c = (await listWorkspaces()).find((x) => x.id === w.id)?.sync
      if (!c) return { ok: false, code: 'not-synced', message: '這個工作區沒有同步到 Relay' }
      const r = await result(() => moveToRelay(accounts, c, url, room))
      if (r.ok) await host.setSyncConfig({ url, room: r.data.room })
      return r
    },
    async e2eeLinkKey(docId) {
      if (!isLeader()) return ((await ask({ t: 'rpc', method: 'e2eeLinkKey', args: [docId] })) as RelayResult<string> | undefined) ?? { ok: false, code: 'tabs', message: '別的分頁沒有回應' }
      const session = e2ee
      if (!session || !syncState.e2ee) return { ok: false, code: 'not-e2ee', message: '這個工作區沒有開啟端對端加密' }
      return result(() => session.linkKey(docId))
    },
    async e2eeAddLink(url, room, code, key) {
      setPendingLinks(url, room, [...pendingLinks(url, room).filter((l) => l.code !== code), { code, key }])
      if (!current) return
      const w = current
      const c = (await listWorkspaces()).find((x) => x.id === w.id)?.sync
      if (c && relayOrigin(c.url) === relayOrigin(url) && c.room === room && current === w) {
        stopSync()
        startSync(w, c)
      }
    },
    async leaveWorkspace() {
      const w = await ws()
      const c = (await listWorkspaces()).find((x) => x.id === w.id)?.sync
      if (!c) return { ok: false, code: 'not-synced', message: '這個工作區沒有同步到 Relay' }
      const user = await accounts.account(c.url)
      if (!user) return { ok: false, code: 'auth', message: '需要登入這台 Relay' }
      const room = encodeURIComponent(c.room)
      let r = await accounts.call(c.url, 'DELETE', `/api/rooms/${room}/members/${encodeURIComponent(user.id)}`)
      // 不是成員：可能是訪客
      if (!r.ok && (r.code === 'not-found' || r.code === 'forbidden')) r = await accounts.call(c.url, 'DELETE', `/api/rooms/${room}/shared`)
      if (!r.ok && r.code !== 'not-found' && r.code !== 'forbidden') return r
      await host.setSyncConfig(null)
      w.clearE2eeState()
      return { ok: true, data: null }
    },
    listWorkspaces,
    createWorkspace,
    async renameWorkspace(id, name) {
      const tx = (await reg()).transaction('workspaces', 'readwrite')
      const store = tx.objectStore('workspaces')
      const info = (await req(store.get(id))) as WorkspaceInfo | undefined
      if (!info) throw new Error(`找不到 workspace：${id}`)
      info.name = name.trim() || info.name
      store.put(info)
      await done(tx)
    },
    openWorkspace,
    openDoc: async (docId) => (await ws()).loadDoc(docId),
    async pushUpdate(docId, update) {
      await (await ws()).pushUpdate(docId, update)
      post({ t: 'update', docId, update, kind: 'local' })
      if (!isLeader()) return // 領頭的分頁收到廣播後送出
      sync?.pushLocal(docId, update)
      if (syncState.e2ee) e2ee?.touched()
      github?.schedule()
    },
    onUpdate(docId, cb) {
      let set = docSubs.get(docId)
      if (!set) docSubs.set(docId, (set = new Set()))
      set.add(cb)
      return () => set.delete(cb)
    },
    getGitHubConfig: () => gh().config(),
    setGitHubConfig: (s) => gh().configure(s),
    pushToGitHub: () => gh().push(),
    async importFromGitHub(input) {
      const { name } = parseRepo(input.repo)
      const snap = await fetchSnapshot({ repo: input.repo, branch: input.branch || undefined, token: input.token || undefined, api: opts.githubApi })
      const r = await host.importWorkspace({ name, files: snap.files })
      if (!r) throw new Error('匯入失敗')
      return r
    },
    getMirror: async () => null,
    async setMirror() {
      throw new Error('Web 版不支援鏡像資料夾')
    },
    async getSyncConfig() {
      const w = await ws()
      return (await listWorkspaces()).find((x) => x.id === w.id)?.sync ?? null
    },
    async setSyncConfig(config) {
      const w = await ws()
      const c = config ? validateSyncConfig(config) : null
      const tx = (await reg()).transaction('workspaces', 'readwrite')
      const store = tx.objectStore('workspaces')
      const info = (await req(store.get(w.id))) as WorkspaceInfo | undefined
      if (!info) throw new Error(`找不到 workspace：${w.id}`)
      if (c) info.sync = c
      else delete info.sync
      store.put(info)
      await done(tx)
      stopSync()
      startSync(w, c ?? undefined)
    },
    onSyncStatus(cb) {
      statusListeners.add(cb)
      cb(syncState)
      return () => statusListeners.delete(cb)
    },
    sendAwareness(payload) {
      if (isLeader()) sync?.pushAwareness(payload)
      else post({ t: 'aw-out', payload })
    },
    onAwareness(cb) {
      awarenessListeners.add(cb)
      return () => awarenessListeners.delete(cb)
    },
    relayAccount: (url) => accounts.account(url),
    relayLogin: (url, email, password) => accounts.login(url, email, password),
    relayRegister: (url, input) => accounts.register(url, input),
    relayLogout: (url) => accounts.logout(url),
    relayMagicLink: (url, email) => accounts.magicStart(url, email),
    relayMagicPoll: (url, id) => accounts.magicPoll(url, id),
    relayCall: (url, method, path, body) => accounts.call(url, method, path, body),
    async relaySharedNodes() {
      if (!isLeader()) return ((await ask({ t: 'rpc', method: 'relaySharedNodes', args: [] })) as RelayResult<RelaySharedNode[]> | undefined) ?? { ok: false, code: 'tabs', message: '別的分頁沒有回應' }
      const w = await ws()
      const c = (await listWorkspaces()).find((x) => x.id === w.id)?.sync
      if (!c) return { ok: false, code: 'not-synced', message: '這個工作區沒有同步' }
      const session = e2ee
      if (syncState.e2ee && session) return result(() => session.sharedNodes())
      return accounts.call<RelaySharedNode[]>(c.url, 'GET', `/api/rooms/${encodeURIComponent(c.room)}/shared`)
    },
    e2eeStatus: (url) => result(() => e2eeAccounts.status(url)),
    async e2eeSetup(url) {
      const r = await result(() => e2eeAccounts.setup(url))
      if (r.ok) await restartSyncFor(url)
      return r
    },
    async e2eeRestore(url, code) {
      const r = await result(async () => {
        await e2eeAccounts.restore(url, code)
        return null
      })
      if (r.ok) await restartSyncFor(url)
      return r
    },
    e2eeTokenKey: (url, tokenId) => result(() => e2eeAccounts.tokenKey(url, tokenId)),
    e2eeRequestDevice: (url) => result(() => e2eeAccounts.requestDevice(url)),
    async e2eeCheckDevice(url, id) {
      const r = await result(() => e2eeAccounts.checkDevice(url, id))
      if (r.ok && r.data) await restartSyncFor(url)
      return r
    },
    e2eeDeviceRequests: (url) => result(() => e2eeAccounts.deviceRequests(url)),
    e2eeApproveDevice: (url, id) =>
      result(async () => {
        await e2eeAccounts.approveDevice(url, id)
        return null
      }),
    e2eeRejectDevice: (url, id) =>
      result(async () => {
        await e2eeAccounts.rejectDevice(url, id)
        return null
      }),
    async e2eeEnable() {
      const w = await ws()
      const config = (await listWorkspaces()).find((x) => x.id === w.id)?.sync
      if (!config) return { ok: false, code: 'not-synced', message: '這個工作區還沒有同步到 Relay' }
      return result(async () => {
        const local = new Set(await w.listBlobs())
        await convertToE2ee({
          config,
          accounts,
          e2eeAccounts,
          crypto: wasmCrypto,
          source: {
            docs: () => w.ws.listDocs(),
            loadDoc: (id) => w.ws.loadDoc(id),
            blobs: () => (w.referencedBlobs() ?? []).filter((id) => local.has(id)),
            getBlob: (id) => w.getLocalBlob(id),
          },
        })
        return null
      })
    },
    async putBlob(data, mime) {
      const ref = await (await ws()).putBlob(data, mime)
      // 同步中的話順便上傳（最多等 10 秒，失敗的話下次補齊時再傳）
      if (!isLeader()) {
        post({ t: 'blob-up', id: ref.id, mime }) // 領頭的分頁上傳
        return ref
      }
      if (blobs && syncState.state === 'online') {
        // E2EE 的訪客沒有工作區的命名金鑰：走收件匣（見 E2eeSession.guestUpload）
        const up = syncState.e2ee && syncState.guest && e2ee ? e2ee.guestUpload(ref.id, mime, data) : blobs.upload(ref.id, mime, data)
        await withTimeout(up.catch((e) => console.warn('[blob] 上傳失敗，稍後補傳', e)), 10_000)
      }
      return ref
    },
    getBlob: async (id) => (await ws()).getBlob(id),
    async blobStatus(ids) {
      const w = await ws()
      const local = new Set(await w.listBlobs())
      return Object.fromEntries(ids.map((id) => [id, blobStatusOf(local.has(id), !!blobs, !!blobs?.isRemote(id))]))
    },
    collectUnusedBlobs: async (o = {}) => (await ws()).collectUnusedBlobs(o.now ?? Date.now(), o.graceMs ?? BLOB_GRACE_MS),
    queryView: async (dbId, viewId) => (await ws()).queryView(dbId, viewId),
    checkFormula: async (dbId, expression) => (await ws()).checkFormula(dbId, expression),
    gifInfo: async (blobId) => (await ws()).gifInfo(blobId),
    gifFrame: async (blobId, index) => (await ws()).gifFrame(blobId, index),
    gifThumbnails: async (blobId, max, height) => (await ws()).gifThumbnails(blobId, max, height),
    search: async (query, limit) => (await ws()).search(query, limit),
    backlinks: async (title) => (await ws()).backlinks(title),
    openTasks: async (limit) => (await ws()).openTasks(limit),
    cardPages: async (limit) => (await ws()).cardPages(limit),
    listVersions: async (docId) => (await ws()).listVersions(docId),
    getVersion: async (id) => (await ws()).getVersion(id),
    saveVersion: async (docId, kind, name) => (await ws()).saveVersion(docId, kind, name),
    renameVersion: async (id, name) => (await ws()).renameVersion(id, name),
    deleteVersion: async (id) => (await ws()).deleteVersion(id),
    exportFiles: async () => (await ws()).exportFiles(),
    async exportWorkspace() {
      const w = await ws()
      const name = ((await listWorkspaces()).find((x) => x.id === w.id)?.name ?? 'share-doc').replace(/[\\/:*?"<>|]/g, '_')
      const files = await w.exportFiles()
      const { zipSync } = await import('fflate') // 只有匯出、匯入用得到，不放進主 bundle
      const zip = zipSync(Object.fromEntries(files.map((f) => [`${name}/${f.path}`, f.data])), { level: 6 })
      const filename = `${name}-${new Date().toISOString().slice(0, 10)}.zip`
      const url = URL.createObjectURL(new Blob([zip as BlobPart], { type: 'application/zip' }))
      const a = document.createElement('a')
      a.href = url
      a.download = filename
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
      return { location: filename, files: files.length }
    },
    async importWorkspace(input) {
      let name: string
      let files: ExportedFile[]
      if (input) {
        name = input.name
        files = input.files
      } else {
        const file = await pickZip()
        if (!file) return null
        name = file.name.replace(/\.zip$/i, '')
        const { unzipSync } = await import('fflate')
        const entries = unzipSync(new Uint8Array(await file.arrayBuffer()))
        files = expandZips(
          Object.entries(entries)
            .filter(([p]) => !p.endsWith('/') && !p.startsWith('__MACOSX/'))
            .map(([path, data]) => ({ path, data })),
          (data) => unzipSync(data),
        )
      }
      files = stripCommonRoot(files)
      const [docs, blobs, report] = planImport(files.map((f) => [f.path, f.data])) as [[string, Uint8Array][], [string, Uint8Array][], string]
      const workspace = await createWorkspace(name)
      await openWorkspace(workspace.id)
      const w = await ws()
      for (const [mime, data] of blobs) await w.putBlob(data, mime)
      for (const [id, update] of docs) await w.pushUpdate(id, update)
      return { workspace, report: JSON.parse(report) as ImportReport }
    },
  }
  return host
}

/** 請瀏覽器把這個網站的資料標記成「不要自動清除」。回傳是否成功。 */
export async function requestPersistentStorage(): Promise<boolean> {
  if (!navigator.storage?.persist) return false
  if (await navigator.storage.persisted()) return true
  return navigator.storage.persist()
}
