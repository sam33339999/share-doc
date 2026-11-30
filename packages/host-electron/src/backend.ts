// 在 Electron main process（或測試時的 Node）裡執行：管理 workspace 清單，並把呼叫轉給 Rust（napi）。
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import {
  clockNow, validateSyncConfig, type Blob, type BlobRef, type ExportedFile, type FormulaCheck, type GifInfo, type GifThumbsMeta, type ImportReport,
  type Backlink, type SearchHit, type SyncConfig, type SyncStatus, type ViewResult, type WorkspaceInfo,
} from '@share-doc/host-api'
import { SyncClient, type SyncEngine } from '@share-doc/sync-client'
import { MirrorWriter } from './mirror'

// @share-doc/native 是 CommonJS + 原生 .node 檔；用 default import，ESM（測試）和 CJS（Electron main）都能用。
import native from '@share-doc/native'
type NativeWorkspace = InstanceType<typeof native.NativeWorkspace>

interface Registry {
  version: 1
  workspaces: WorkspaceInfo[]
}

export class DesktopBackend {
  private current: { id: string; ws: NativeWorkspace } | null = null
  private listeners = new Set<(docId: string, update: Uint8Array) => void>()
  private sync: SyncClient | null = null
  private mirror: MirrorWriter | null = null
  private syncState: SyncStatus = { state: 'off' }
  private statusListeners = new Set<(s: SyncStatus) => void>()

  constructor(private readonly root: string) {
    mkdirSync(join(root, 'workspaces'), { recursive: true })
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

  openWorkspace(id: string) {
    if (!this.listWorkspaces().some((w) => w.id === id)) throw new Error(`找不到 workspace：${id}`)
    if (this.current?.id === id) return
    this.stopSync()
    this.stopMirror()
    const dir = this.workspaceDir(id)
    mkdirSync(dir, { recursive: true })
    this.current = { id, ws: native.NativeWorkspace.open(join(dir, 'workspace.sqlite')) }
    this.startSync()
    this.startMirror()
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
    this.mirror?.schedule()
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

  syncStatus(): SyncStatus {
    return this.syncState
  }

  onSyncStatus(cb: (s: SyncStatus) => void) {
    this.statusListeners.add(cb)
    return () => this.statusListeners.delete(cb)
  }

  private setSyncState(s: SyncStatus) {
    this.syncState = s
    for (const l of this.statusListeners) l(s)
  }

  private startSync() {
    const config = this.getSyncConfig()
    if (!config || !this.current) return
    const ws = this.current.ws
    const buf = (u: Uint8Array) => Buffer.from(u.buffer, u.byteOffset, u.byteLength)
    const engine: SyncEngine = {
      hello: (room, client) => new Uint8Array(ws.syncHello(room, client)),
      manifest: () => new Uint8Array(ws.syncManifest()),
      encodeUpdate: (docId, update) => new Uint8Array(ws.syncEncodeUpdate(docId, buf(update))),
      receive(data) {
        const r = ws.syncReceive(buf(data))
        switch (r.kind) {
          case 'welcome':
            return { kind: 'welcome', version: r.version ?? 0 }
          case 'error':
            return { kind: 'error', code: r.code ?? '', message: r.message ?? '' }
          case 'awareness':
            return { kind: 'awareness', payload: new Uint8Array(r.payload ?? []) }
          default:
            return {
              kind: 'sync',
              replies: r.replies.map((x) => new Uint8Array(x)),
              applied: r.applied.map((a) => ({ docId: a.docId, update: new Uint8Array(a.update) })),
            }
        }
      },
    }
    this.sync = new SyncClient({
      config,
      engine,
      client: 'desktop',
      onApplied: (docId, update) => {
        this.emitUpdate(docId, update)
        this.mirror?.schedule()
      },
      onStatus: (s) => this.setSyncState(s),
    })
    this.sync.start()
  }

  private stopSync() {
    this.sync?.stop()
    this.sync = null
    this.setSyncState({ state: 'off' })
  }

  /** 關閉 App 前呼叫。 */
  dispose() {
    this.stopSync()
    this.stopMirror()
  }

  putBlob(data: Uint8Array, mime: string): BlobRef {
    return this.ws().putBlob(Buffer.from(data.buffer, data.byteOffset, data.byteLength), mime)
  }

  getBlob(id: string): Blob | null {
    const b = this.ws().getBlob(id)
    return b ? { mime: b.mime, data: new Uint8Array(b.data) } : null
  }

  queryView(dbId: string, viewId: string): ViewResult {
    const { nowMs, tzOffsetMin } = clockNow()
    return JSON.parse(this.ws().queryView(dbId, viewId, nowMs, tzOffsetMin)) as ViewResult
  }

  checkFormula(dbId: string, expression: string): FormulaCheck {
    return JSON.parse(this.ws().checkFormula(dbId, expression)) as FormulaCheck
  }

  gifInfo(blobId: string): GifInfo {
    return JSON.parse(this.ws().gifInfo(blobId)) as GifInfo
  }

  gifFrame(blobId: string, index: number): Uint8Array {
    return new Uint8Array(this.ws().gifFrame(blobId, index))
  }

  gifThumbnails(blobId: string, max: number, height: number): { meta: GifThumbsMeta; data: Uint8Array } {
    const r = this.ws().gifThumbnails(blobId, max, height)
    return { meta: JSON.parse(r.meta) as GifThumbsMeta, data: new Uint8Array(r.data) }
  }

  search(query: string, limit = 50): SearchHit[] {
    return JSON.parse(this.ws().search(query, limit)) as SearchHit[]
  }

  backlinks(title: string): Backlink[] {
    return JSON.parse(this.ws().backlinks(title)) as Backlink[]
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
    return out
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
    return basename(dir)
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
