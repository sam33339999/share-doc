// `[[連結]]` 在 UI 端的共用工具：讀資料庫的列、打開連結、改名時改寫別人的連結。
import type { DocRegistry, Host } from '@share-doc/host-api'
import {
  addRow, applyTextChanges, createNode, findByTitle, linkRewrites, resolveLinkPath, rowsOf, splitTarget, type RowRef, type TreeNode,
} from '@share-doc/model'
import { useEffect, useState } from 'react'
import type * as Y from 'yjs'
import { useYDoc } from './host-context'

/** 讀某個資料庫目前的列（打開它的 Doc，用完就放掉）。 */
export async function loadRows(registry: DocRegistry, dbId: string): Promise<RowRef[]> {
  const doc = await registry.acquire(dbId)
  try {
    return rowsOf(doc)
  } finally {
    registry.release(dbId)
  }
}

export interface OpenLinkDeps {
  registry: DocRegistry
  workspace: Y.Doc
  tree: Map<string, TreeNode>
  open: (id: string) => void
  openRow: (dbId: string, rowId: string) => void
  /** 連結的目標不存在、幫使用者建立了新的筆記或資料列。 */
  onCreated: (title: string) => void
}

/** 點 `[[連結]]`：筆記、資料庫、資料列；不存在時建立新的筆記（或在那個資料庫新增一列）。 */
export async function openWikiLink(target: string, d: OpenLinkDeps) {
  // 標題本身有 # 的（「C#」）完全相同時優先，否則 # 後面是片段
  const whole = findByTitle(d.tree, target)
  if (whole) return d.open(whole.id)
  const { path } = splitTarget(target)
  const title = path.trim()
  if (!title) return
  const r = await resolveLinkPath(d.tree, title, (id) => loadRows(d.registry, id))
  switch (r.kind) {
    case 'node':
      return d.open(r.node.id)
    case 'row':
      return d.openRow(r.dbId, r.rowId)
    case 'missing-row': {
      const doc = await d.registry.acquire(r.dbId)
      try {
        const rowId = addRow(doc, { title: r.rowTitle })
        d.openRow(r.dbId, rowId)
      } finally {
        d.registry.release(r.dbId)
      }
      return d.onCreated(title)
    }
    case 'missing':
      d.open(createNode(d.workspace, { kind: 'note', title }))
      return d.onCreated(title)
  }
}

/**
 * 改名之後，把連到舊路徑的 `[[舊路徑]]` 改成新路徑（保留 #片段 和 |顯示文字）。
 * 用 Rust 的反向連結索引找出有連結的筆記和資料列，只打開那些文件。回傳改了幾篇。
 */
export async function rewriteLinks(host: Host, registry: DocRegistry, renames: { from: string; to: string }[]): Promise<number> {
  const todo = renames.filter((r) => r.from.trim() && r.to.trim() && r.from.trim() !== r.to.trim())
  if (!todo.length) return 0
  await registry.flush() // 索引要包含剛打的字
  const changed = new Set<string>()
  for (const { from, to } of todo) {
    for (const b of await host.backlinks(from)) {
      const doc = await registry.acquire(b.id)
      try {
        const text = doc.getText('body')
        const changes = linkRewrites(text.toString(), from, to)
        if (changes.length) {
          applyTextChanges(text, changes)
          changed.add(b.id)
        }
      } finally {
        registry.release(b.id)
      }
    }
  }
  await registry.flush()
  return changed.size
}

/** 節點改名前，它是不是 `[[舊標題]]` 實際會連到的那個（沒有被更早建立的同名節點蓋掉）。 */
export function wasLinkTarget(tree: Map<string, TreeNode>, id: string, oldTitle: string): boolean {
  const node = tree.get(id)
  if (!node || node.kind === 'folder' || !oldTitle.trim()) return false
  const other = findByTitle(new Map([...tree].filter(([k]) => k !== id)), oldTitle)
  return !other || other.created > node.created
}

/** 某個資料庫的列（依列順序），資料庫有變動就更新；還沒載入時是 null。 */
export function useDbRows(dbId: string): RowRef[] | null {
  const doc = useYDoc(dbId)
  const [rows, setRows] = useState<RowRef[] | null>(null)
  useEffect(() => {
    if (!doc) return
    const update = () => setRows(rowsOf(doc))
    update()
    doc.on('update', update)
    return () => doc.off('update', update)
  }, [doc])
  return rows
}
