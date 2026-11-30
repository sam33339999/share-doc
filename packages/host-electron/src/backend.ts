// 在 Electron main process（或測試時的 Node）裡執行：管理 workspace 清單，並把呼叫轉給 Rust（napi）。
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { clockNow, type Blob, type BlobRef, type FormulaCheck, type GifInfo, type GifThumbsMeta, type ViewResult, type WorkspaceInfo } from '@share-doc/host-api'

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
    const dir = this.workspaceDir(id)
    mkdirSync(dir, { recursive: true })
    this.current = { id, ws: native.NativeWorkspace.open(join(dir, 'workspace.sqlite')) }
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

  /** 之後的同步或匯入用：通知 UI 有外部 update。 */
  onUpdate(cb: (docId: string, update: Uint8Array) => void) {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  emitUpdate(docId: string, update: Uint8Array) {
    for (const l of this.listeners) l(docId, update)
  }
}
