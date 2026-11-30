// 改名時自動更新別人連過來的 `[[舊標題]]`：筆記、資料庫（連帶 `[[資料庫/列]]`）、資料列。
//
// 只處理這台裝置上的改名（同步來的改名由改名的那台處理），而且等「改完」才改寫：
// 輸入框失去焦點、頁面關閉、或停止編輯 5 秒。逐字改寫的話，打到一半的標題可能剛好跟別篇同名，
// 連結就會被導到別篇去。
import { HOST_ORIGIN } from '@share-doc/host-api'
import { t } from '@share-doc/i18n'
import { findByTitle, nodesMap, rowLinkPath, rowsMap, rowsOf, TITLE_PROP, type RowRef, type TreeNode } from '@share-doc/model'
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import * as Y from 'yjs'
import { useHost } from './host-context'
import { loadRows, rewriteLinks, wasLinkTarget } from './links'
import { useWorkspace } from './workspace-context'

const IDLE_MS = 5000

interface Pending {
  from: string
  to: string
}

export class LinkMaintainer {
  private nodes = new Map<string, Pending>()
  private rows = new Map<string, Pending & { dbId: string; dbDoc: Y.Doc }>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private running: Promise<void> = Promise.resolve()

  constructor(
    private readonly deps: {
      tree: () => Map<string, TreeNode>
      loadRows: (dbId: string) => Promise<RowRef[]>
      rewrite: (renames: { from: string; to: string }[]) => Promise<number>
      onDone?: (docs: number) => void
    },
  ) {}

  nodeRenamed(id: string, from: string, to: string) {
    const p = this.nodes.get(id)
    this.nodes.set(id, { from: p?.from ?? from, to })
    this.schedule()
  }

  rowRenamed(dbId: string, dbDoc: Y.Doc, rowId: string, from: string, to: string) {
    const p = this.rows.get(rowId)
    this.rows.set(rowId, { dbId, dbDoc, from: p?.from ?? from, to })
    this.schedule()
  }

  private schedule() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.flush(), IDLE_MS)
  }

  /** 現在就處理累積的改名（失去焦點、關閉頁面時）。 */
  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.running = this.running.then(() => this.process()).catch((e) => console.error('[links] 更新連結失敗', e))
    return this.running
  }

  private async process() {
    const tree = this.deps.tree()
    const renames: { from: string; to: string }[] = []
    // 新標題跟另一個（較早建立的）同名：連結本來就會指到那邊，改寫也沒用
    const free = (id: string, title: string) => {
      const other = findByTitle(new Map([...tree].filter(([k]) => k !== id)), title)
      return !other || other.created > (tree.get(id)?.created ?? 0)
    }

    for (const [id, p] of [...this.nodes]) {
      // 標題暫時是空的（正在重打）：先留著，等有新標題再說
      if (!p.to.trim()) continue
      this.nodes.delete(id)
      if (p.from.trim() === p.to.trim() || !wasLinkTarget(tree, id, p.from) || !free(id, p.to)) continue
      renames.push({ from: p.from.trim(), to: p.to.trim() })
      // 資料庫改名：[[舊資料庫/列]] 也要改
      if (tree.get(id)?.kind === 'database') {
        const titles = new Set((await this.deps.loadRows(id)).map((r) => r.title.trim()).filter(Boolean))
        for (const r of titles) renames.push({ from: rowLinkPath(p.from, r), to: rowLinkPath(p.to, r) })
      }
    }

    // 判斷「原本是不是連結目標」要用改名前的標題（同一批裡前面的列可能也改了名）
    const before = new Map([...this.rows].map(([id, p]) => [id, p.from]))
    for (const [rowId, p] of [...this.rows]) {
      if (!p.to.trim()) continue
      this.rows.delete(rowId)
      const db = tree.get(p.dbId)
      if (!db?.title.trim() || p.from.trim() === p.to.trim()) continue
      const rows = rowsOf(p.dbDoc)
      const index = rows.findIndex((r) => r.id === rowId)
      const same = (a: string, b: string) => a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase()
      // 舊標題被排在前面的同名列蓋掉、或新標題會被前面的同名列蓋掉：不改
      if (rows.slice(0, index).some((r) => same(before.get(r.id) ?? r.title, p.from) || same(r.title, p.to))) continue
      renames.push({ from: rowLinkPath(db.title, p.from), to: rowLinkPath(db.title, p.to) })
    }

    if (!renames.length) return
    const n = await this.deps.rewrite(renames)
    if (n) this.deps.onDone?.(n)
  }

  dispose() {
    void this.flush()
  }
}

const Ctx = createContext<LinkMaintainer | null>(null)

/** 放在 WorkspaceProvider 裡面：追蹤筆記和資料庫的改名。資料列由 useRowRenameTracking 追蹤。 */
export function LinkMaintenance({ children }: { children: ReactNode }) {
  const { host, registry } = useHost()
  const ws = useWorkspace()
  const [latest] = useState(() => ({ tree: ws.tree }))
  latest.tree = ws.tree
  const [maintainer] = useState(
    () =>
      new LinkMaintainer({
        tree: () => latest.tree,
        loadRows: (id) => loadRows(registry, id),
        rewrite: (renames) => rewriteLinks(host, registry, renames),
        onDone: (n) => toast(t('links.updated', { count: n })),
      }),
  )

  useEffect(() => {
    const nodes = nodesMap(ws.doc)
    const onChange = (events: Y.YEvent<Y.AbstractType<unknown>>[], tr: Y.Transaction) => {
      if (!tr.local || tr.origin === HOST_ORIGIN) return
      for (const e of events) {
        const change = e.changes.keys.get('title')
        const id = e.path[0]
        if (change?.action !== 'update' || typeof id !== 'string' || !(e.target instanceof Y.Map)) continue
        maintainer.nodeRenamed(id, String(change.oldValue ?? ''), String(e.target.get('title') ?? ''))
      }
    }
    nodes.observeDeep(onChange)
    // 輸入框失去焦點（標題、樹狀圖的改名、表格的儲存格）：改完了
    const onFocusOut = (e: FocusEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) void maintainer.flush()
    }
    const onHide = () => void maintainer.flush()
    document.addEventListener('focusout', onFocusOut)
    addEventListener('pagehide', onHide)
    return () => {
      nodes.unobserveDeep(onChange)
      document.removeEventListener('focusout', onFocusOut)
      removeEventListener('pagehide', onHide)
      maintainer.dispose()
    }
  }, [ws.doc, maintainer])

  return <Ctx.Provider value={maintainer}>{children}</Ctx.Provider>
}

/** 資料庫頁面：追蹤這個資料庫裡資料列的改名。 */
export function useRowRenameTracking(dbId: string, dbDoc: Y.Doc | null) {
  const maintainer = useContext(Ctx)
  useEffect(() => {
    if (!dbDoc || !maintainer) return
    const rows = rowsMap(dbDoc)
    const onChange = (events: Y.YEvent<Y.AbstractType<unknown>>[], tr: Y.Transaction) => {
      if (!tr.local || tr.origin === HOST_ORIGIN) return
      for (const e of events) {
        const change = e.changes.keys.get(TITLE_PROP)
        const rowId = e.path[0]
        if (change?.action !== 'update' || typeof rowId !== 'string' || !(e.target instanceof Y.Map)) continue
        maintainer.rowRenamed(dbId, dbDoc, rowId, String(change.oldValue ?? ''), String(e.target.get(TITLE_PROP) ?? ''))
      }
    }
    rows.observeDeep(onChange)
    return () => {
      rows.unobserveDeep(onChange)
      void maintainer.flush()
    }
  }, [dbId, dbDoc, maintainer])
}
