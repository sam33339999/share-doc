// Web 版的 Host：Rust core 編成 wasm（文件正本在記憶體），資料存在 IndexedDB。
import { clockNow, type Blob, type BlobRef, type FormulaCheck, type GifInfo, type GifThumbsMeta, type Host, type ViewResult, type WorkspaceInfo } from '@share-doc/host-api'
import init, { isValidDocId, WasmWorkspace } from '../pkg/sd_bindings_wasm.js'
import { done, openDb, req } from './idb'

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

class OpenWorkspace {
  private counts = new Map<string, number>()
  private constructor(readonly id: string, readonly db: IDBDatabase, readonly ws: WasmWorkspace) {}

  static async open(prefix: string, id: string) {
    await ensureWasm()
    const db = await openDb(`${prefix}-ws-${id}`, 1, (db) => {
      db.createObjectStore('snapshots', { keyPath: 'docId' })
      const u = db.createObjectStore('updates', { keyPath: 'seq', autoIncrement: true })
      u.createIndex('docId', 'docId')
      db.createObjectStore('blobs', { keyPath: 'id' })
    })
    const w = new OpenWorkspace(id, db, new WasmWorkspace())
    await w.hydrateAll()
    return w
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
    const tx = this.db.transaction('updates', 'readwrite')
    tx.objectStore('updates').add({ docId, data: new Uint8Array(update) } satisfies UpdateRow)
    await done(tx)
    const n = (this.counts.get(docId) ?? 0) + 1
    this.counts.set(docId, n)
    if (n >= COMPACT_THRESHOLD) await this.compact(docId)
  }

  /** 把某份文件的 update 合併成快照（同一個 transaction 裡寫快照、刪 update）。 */
  async compact(docId: string) {
    const state = this.ws.loadDoc(docId)
    const tx = this.db.transaction(['snapshots', 'updates'], 'readwrite')
    tx.objectStore('snapshots').put({ docId, data: state })
    const idx = tx.objectStore('updates').index('docId')
    const keys = await req(idx.getAllKeys(docId))
    for (const k of keys) tx.objectStore('updates').delete(k)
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

  async getBlob(id: string): Promise<Blob | null> {
    if (!/^[0-9a-f]{64}$/.test(id)) throw new Error(`無效的參數：blob id: ${id}`)
    const tx = this.db.transaction('blobs', 'readonly')
    const row = (await req(tx.objectStore('blobs').get(id))) as { mime: string; data: Uint8Array } | undefined
    return row ? { mime: row.mime, data: row.data } : null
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

  close() {
    this.db.close()
    this.ws.free()
  }
}

export interface WasmHostOptions {
  /** IndexedDB 資料庫名稱前綴（測試時用來隔離）。 */
  prefix?: string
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

  return {
    platform: 'web',
    listWorkspaces,
    async createWorkspace(name) {
      const info: WorkspaceInfo = { id: crypto.randomUUID(), name: name.trim() || '未命名', createdAt: Date.now() }
      const tx = (await reg()).transaction('workspaces', 'readwrite')
      tx.objectStore('workspaces').add(info)
      await done(tx)
      return info
    },
    async renameWorkspace(id, name) {
      const tx = (await reg()).transaction('workspaces', 'readwrite')
      const store = tx.objectStore('workspaces')
      const info = (await req(store.get(id))) as WorkspaceInfo | undefined
      if (!info) throw new Error(`找不到 workspace：${id}`)
      info.name = name.trim() || info.name
      store.put(info)
      await done(tx)
    },
    async openWorkspace(id) {
      if (current?.id === id) return
      if (!(await listWorkspaces()).some((w) => w.id === id)) throw new Error(`找不到 workspace：${id}`)
      current?.close()
      current = null
      opening = OpenWorkspace.open(prefix, id)
      try {
        current = await opening
      } finally {
        opening = null
      }
    },
    openDoc: async (docId) => (await ws()).loadDoc(docId),
    pushUpdate: async (docId, update) => (await ws()).pushUpdate(docId, update),
    onUpdate: () => () => {},
    putBlob: async (data, mime) => (await ws()).putBlob(data, mime),
    getBlob: async (id) => (await ws()).getBlob(id),
    queryView: async (dbId, viewId) => (await ws()).queryView(dbId, viewId),
    checkFormula: async (dbId, expression) => (await ws()).checkFormula(dbId, expression),
    gifInfo: async (blobId) => (await ws()).gifInfo(blobId),
    gifFrame: async (blobId, index) => (await ws()).gifFrame(blobId, index),
    gifThumbnails: async (blobId, max, height) => (await ws()).gifThumbnails(blobId, max, height),
  }
}

/** 請瀏覽器把這個網站的資料標記成「不要自動清除」。回傳是否成功。 */
export async function requestPersistentStorage(): Promise<boolean> {
  if (!navigator.storage?.persist) return false
  if (await navigator.storage.persisted()) return true
  return navigator.storage.persist()
}
