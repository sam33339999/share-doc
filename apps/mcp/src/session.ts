// MCP server 的工作階段：自己的本地副本 + 連到 Relay 的同一個 room，跟 App 一樣是一個共編者。
//
// 組法跟桌面版一樣（DesktopBackend → dispatch → createElectronHost），只是不經過 Electron IPC，
// 所以同步、正本（SQLite）、搜尋、資料庫查詢都用同一套程式。
import { mkdirSync } from 'node:fs'
import { DocRegistry, Presence, relayOrigin, type Host, type PresenceUser, type RelaySharedNode, type SyncStatus } from '@share-doc/host-api'
import { DesktopBackend, MemorySecrets, relayTokenKey } from '@share-doc/host-electron/backend'
import { dispatch } from '@share-doc/host-electron/bridge'
import { createElectronHost } from '@share-doc/host-electron/renderer'
import { WORKSPACE_DOC_ID, type TreeNode } from '@share-doc/model'
import type { Awareness } from 'y-protocols/awareness'
import type * as Y from 'yjs'

export interface SessionOptions {
  /** Relay 的 WebSocket 位址，例如 ws://127.0.0.1:8787/sync */
  relay: string
  /** 要加入的 room（App 的「同步」設定裡的 Room ID）。 */
  room: string
  /** 個人存取 token（App 設定頁的「帳號」裡建立）。權限跟建立它的帳號一樣。 */
  token: string
  /** 端對端加密的工作區：建立 token 時一起產生的金鑰（SHARE_DOC_KEY）。 */
  e2eeKey?: string
  /** 本地副本放哪裡。 */
  data: string
  /** 在 App 裡顯示的名稱和顏色。 */
  user: PresenceUser
  /** 打字效果：每一段之間等多久（毫秒）。0 = 一次寫完。 */
  typingMs: number
  /** 寫完之後，游標和頭像在 App 裡留多久（毫秒）。 */
  lingerMs: number
  /** 等第一次同步的上限（毫秒）。 */
  syncTimeoutMs: number
}

export const DEFAULT_OPTIONS = {
  user: { name: 'Claude', color: '#d97757', colorLight: '#d9775733' },
  typingMs: 18,
  lingerMs: 8000,
  syncTimeoutMs: 10_000,
} satisfies Partial<SessionOptions>

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface Held {
  doc: Y.Doc
  awareness: Awareness
  timer: ReturnType<typeof setTimeout> | null
}

export class Session {
  private held = new Map<string, Held>()
  private workspaceDoc: Y.Doc | null = null

  private constructor(
    readonly opts: SessionOptions,
    readonly backend: DesktopBackend,
    readonly host: Host,
    readonly registry: DocRegistry,
    readonly presence: Presence,
  ) {}

  static async open(opts: SessionOptions): Promise<Session> {
    mkdirSync(opts.data, { recursive: true })
    // token 只放在記憶體（每次啟動從環境變數拿），不寫進資料夾
    const secrets = new MemorySecrets()
    secrets.set(relayTokenKey(relayOrigin(opts.relay)), opts.token)
    const backend = new DesktopBackend(opts.data, { secrets, e2eeKey: opts.e2eeKey })
    const host = createElectronHost({
      call: async (m, ...a) => dispatch(backend, m, a),
      onUpdate: (cb) => backend.onUpdate(cb),
      onSyncStatus: (cb) => backend.onSyncStatus(cb),
      onAwareness: (cb) => backend.onAwareness(cb),
    })
    // 每個 room 一個本地工作區（名稱就是 room），之後重開沿用，不用每次從頭下載
    const name = `mcp:${opts.room}`
    const ws = (await host.listWorkspaces()).find((w) => w.name === name) ?? (await host.createWorkspace(name))
    await host.openWorkspace(ws.id)
    const registry = new DocRegistry(host)
    const presence = new Presence(host)
    presence.setUser(opts.user)
    const s = new Session(opts, backend, host, registry, presence)
    const synced = s.waitForSync()
    await host.setSyncConfig({ url: opts.relay, room: opts.room })
    await synced
    s.workspaceDoc = await registry.acquire(WORKSPACE_DOC_ID)
    return s
  }

  get status(): SyncStatus {
    return this.backend.syncStatus()
  }

  /**
   * 能不能寫（寫了也會被 Relay 擋下的，直接告訴模型）：
   * 不給 docId = 檔案樹（新增頁面），viewer 和訪客都不行；給 docId = 那份文件，工作區角色和單篇權限取高的。
   */
  canWrite(docId?: string): boolean {
    const s = this.status
    if (!s.role && !s.guest) return true
    if (docId === undefined) return !s.guest && s.role !== 'viewer'
    return [s.role, s.docs?.[docId]].some((r) => r === 'editor' || r === 'owner')
  }

  get guest(): boolean {
    return !!this.status.guest
  }

  private shared: { rev: number; nodes: TreeNode[] } | null = null

  /** 訪客看得到的頁面（Relay 不送檔案樹，另外要清單）。權限或標題改了 accessRev 會變，就重新抓。 */
  async sharedNodes(): Promise<TreeNode[]> {
    const s = this.status
    if (!s.guest) return []
    const rev = s.accessRev ?? 0
    if (this.shared?.rev === rev) return this.shared.nodes
    const r = await this.host.relayCall<RelaySharedNode[]>(this.opts.relay, 'GET', `/api/rooms/${encodeURIComponent(this.opts.room)}/shared`)
    const nodes = r.ok ? r.data.map((n) => ({ id: n.id, kind: n.kind, title: n.title, parent: n.parent, order: n.order, trashed: false, created: 0 })) : (this.shared?.nodes ?? [])
    this.shared = { rev, nodes }
    return nodes
  }

  /** 檔案樹所在的 Workspace Doc（整個工作階段都開著）。 */
  get workspace(): Y.Doc {
    if (!this.workspaceDoc) throw new Error('工作階段還沒準備好')
    return this.workspaceDoc
  }

  /**
   * 等第一次同步：連上之後，Relay 會把我們缺的內容一次送來。
   * 協定裡沒有「送完了」的訊息，所以等到 300ms 沒有新內容；room 是空的（什麼都沒送）時最多等 1.5 秒。
   * 連不上也不擋：先用本地副本，之後連上會自動補齊。
   */
  private async waitForSync() {
    const started = Date.now()
    const deadline = started + this.opts.syncTimeoutMs
    const online = await new Promise<boolean>((resolve) => {
      const done = (ok: boolean) => {
        off()
        clearTimeout(timer)
        resolve(ok)
      }
      const off = this.backend.onSyncStatus((s) => {
        // 等到收到 Access（工作區角色，或訪客的單篇權限）才算連上
        if (s.state === 'online' && (s.role || s.guest)) done(true)
        else if (s.state === 'error') done(false)
      })
      const timer = setTimeout(() => done(false), this.opts.syncTimeoutMs)
    })
    if (!online) return
    let last = 0
    const off = this.backend.onUpdate(() => (last = Date.now()))
    try {
      const onlineAt = Date.now()
      while (Date.now() < deadline) {
        await sleep(50)
        const now = Date.now()
        if (last ? now - last >= 300 : now - onlineAt >= 1500) break
      }
    } finally {
      off()
    }
  }

  /** 打開文件，用完自動釋放。 */
  async withDoc<T>(docId: string, fn: (doc: Y.Doc) => T | Promise<T>): Promise<T> {
    const doc = await this.registry.acquire(docId)
    try {
      return await fn(doc)
    } finally {
      this.registry.release(docId)
    }
  }

  /**
   * 正在寫的文件：保持打開，並在 App 裡顯示成共編者（頭像、游標）。
   * 最後一次寫入後 lingerMs 才離開，讓使用者看得到剛剛是誰在哪裡改的。
   */
  async editing(docId: string): Promise<{ doc: Y.Doc; awareness: Awareness }> {
    let h = this.held.get(docId)
    if (!h) {
      const doc = await this.registry.acquire(docId)
      h = this.held.get(docId) // acquire 期間可能已經有人拿了
      if (h) this.registry.release(docId)
      else {
        h = { doc, awareness: this.presence.acquire(docId, doc), timer: null }
        this.held.set(docId, h)
      }
    }
    if (h.timer) clearTimeout(h.timer)
    const held = h
    held.timer = setTimeout(() => this.leave(docId, held), this.opts.lingerMs)
    return { doc: held.doc, awareness: held.awareness }
  }

  private leave(docId: string, h: Held) {
    if (this.held.get(docId) !== h) return
    this.held.delete(docId)
    if (h.timer) clearTimeout(h.timer)
    this.presence.release(docId, h.doc)
    this.registry.release(docId)
  }

  /** 等所有修改都寫進本地正本（之後才送得出去、查詢得到）。 */
  flush() {
    return this.registry.flush()
  }

  async close() {
    for (const [id, h] of [...this.held]) this.leave(id, h)
    await this.registry.flush()
    // 讓「離開」的 awareness 和最後的 update 送出去
    await sleep(100)
    if (this.workspaceDoc) this.registry.release(WORKSPACE_DOC_ID)
    this.presence.dispose()
    this.backend.dispose()
  }
}
