// 檔案樹（Workspace Doc 的 `nodes`）的操作。結構約定見 crates/core/src/schema.rs。
import { generateKeyBetween } from 'fractional-indexing'
import * as Y from 'yjs'
import { newId } from './ids'

export const WORKSPACE_DOC_ID = 'workspace'
/** html：正文（`body`）是 HTML 原始碼，在沙盒裡顯示；文件結構跟 note 一樣。 */
export type NodeKind = 'folder' | 'note' | 'database' | 'html'
const KINDS: readonly string[] = ['folder', 'note', 'database', 'html'] satisfies NodeKind[]

export interface TreeNode {
  id: string
  kind: NodeKind
  title: string
  /** 父節點 ID；'' 代表根目錄。 */
  parent: string
  order: string
  trashed: boolean
  created: number
}

export function nodesMap(doc: Y.Doc): Y.Map<Y.Map<unknown>> {
  return doc.getMap('nodes') as Y.Map<Y.Map<unknown>>
}

function read(id: string, m: Y.Map<unknown>): TreeNode | null {
  const kind = m.get('kind')
  if (typeof kind !== 'string' || !KINDS.includes(kind)) return null
  return {
    id,
    kind: kind as NodeKind,
    title: String(m.get('title') ?? ''),
    parent: String(m.get('parent') ?? ''),
    order: String(m.get('order') ?? ''),
    trashed: m.get('trashed') === true,
    created: Number(m.get('created') ?? 0),
  }
}

/** 整棵樹的快照（不含被刪除的節點）。 */
export function readTree(doc: Y.Doc): Map<string, TreeNode> {
  const out = new Map<string, TreeNode>()
  nodesMap(doc).forEach((m, id) => {
    const n = m instanceof Y.Map ? read(id, m) : null
    if (n) out.set(id, n)
  })
  return out
}

function byOrder(a: TreeNode, b: TreeNode) {
  // fractional index 用字串比較；相同時用 id 決定，保證所有副本順序一致。
  return a.order < b.order ? -1 : a.order > b.order ? 1 : a.id < b.id ? -1 : 1
}

/** 同一層裡資料夾排在前面、頁面（筆記、資料庫、HTML）在後面；各組裡面照 `order`（拖曳排的順序）。 */
export const isFolderGroup = (n: Pick<TreeNode, 'kind'>) => n.kind === 'folder'
const byGroupThenOrder = (a: TreeNode, b: TreeNode) => Number(isFolderGroup(b)) - Number(isFolderGroup(a)) || byOrder(a, b)

function siblings(tree: Map<string, TreeNode>, parent: string, opts: { trashed?: boolean } = {}): TreeNode[] {
  const list: TreeNode[] = []
  for (const n of tree.values()) {
    const p = n.parent && tree.has(n.parent) ? n.parent : ''
    if (p === parent && (opts.trashed || !n.trashed)) list.push(n)
  }
  return list
}

/**
 * 某個父節點底下的子節點（已排序：資料夾在前，見 isFolderGroup）。
 * 父節點不存在（例如被永久刪除）的孤兒節點，視為在根目錄。
 */
export function children(tree: Map<string, TreeNode>, parent: string, opts: { trashed?: boolean } = {}): TreeNode[] {
  return siblings(tree, parent, opts).sort(byGroupThenOrder)
}

/**
 * 每個父節點底下的子節點（跟 children 一樣的規則和順序），一次算完：檔案樹要畫好幾層時不用每層都掃一遍所有節點。
 * 沒有子節點的父節點不在 Map 裡。
 */
export function childrenByParent(tree: Map<string, TreeNode>, opts: { trashed?: boolean } = {}): Map<string, TreeNode[]> {
  const out = new Map<string, TreeNode[]>()
  for (const n of tree.values()) {
    if (!opts.trashed && n.trashed) continue
    const p = n.parent && tree.has(n.parent) ? n.parent : ''
    const list = out.get(p)
    if (list) list.push(n)
    else out.set(p, [n])
  }
  for (const list of out.values()) list.sort(byGroupThenOrder)
  return out
}

/** 節點本身或任何祖先被丟進垃圾桶。 */
export function isInTrash(tree: Map<string, TreeNode>, id: string): boolean {
  const seen = new Set<string>()
  let cur = tree.get(id)
  while (cur && !seen.has(cur.id)) {
    if (cur.trashed) return true
    seen.add(cur.id)
    cur = cur.parent ? tree.get(cur.parent) : undefined
  }
  return false
}

/** `id` 是否是 `ancestor` 本身或它的子孫。 */
export function isDescendant(tree: Map<string, TreeNode>, id: string, ancestor: string): boolean {
  const seen = new Set<string>()
  let cur: TreeNode | undefined = tree.get(id)
  while (cur && !seen.has(cur.id)) {
    if (cur.id === ancestor) return true
    seen.add(cur.id)
    cur = cur.parent ? tree.get(cur.parent) : undefined
  }
  return false
}

/** 從根目錄到節點的路徑（不含節點本身）。 */
export function ancestors(tree: Map<string, TreeNode>, id: string): TreeNode[] {
  const out: TreeNode[] = []
  const seen = new Set<string>([id])
  let cur = tree.get(id)
  while (cur?.parent && tree.has(cur.parent) && !seen.has(cur.parent)) {
    seen.add(cur.parent)
    cur = tree.get(cur.parent)!
    out.unshift(cur)
  }
  return out
}

/** 被丟進垃圾桶的「最上層」節點（祖先沒有在垃圾桶裡的）。 */
export function trashRoots(tree: Map<string, TreeNode>): TreeNode[] {
  return [...tree.values()]
    .filter((n) => n.trashed && !(n.parent && tree.has(n.parent) && isInTrash(tree, n.parent)))
    .sort((a, b) => a.title.localeCompare(b.title))
}

/** 在 parent 底下、指定的兩個兄弟節點之間產生排序鍵。 */
function orderBetween(tree: Map<string, TreeNode>, parent: string, before: string | null, after: string | null) {
  // 加在最後面：比所有兄弟（不分組）的 order 都大，在自己那一組也就是最後一個
  const sibs = siblings(tree, parent, { trashed: true }).sort(byOrder)
  const a = before ? tree.get(before)?.order ?? null : null
  const b = after ? tree.get(after)?.order ?? null : null
  if (!before && !after) {
    const last = sibs.at(-1)
    return generateKeyBetween(last?.order || null, null)
  }
  try {
    return generateKeyBetween(a || null, b || null)
  } catch {
    // 兩個副本同時插在同一個位置時可能出現相同的 order，改插在 a 之後的任意位置。
    return generateKeyBetween(a || null, null)
  }
}

export interface CreateNodeOptions {
  kind: NodeKind
  title: string
  parent?: string
  id?: string
}

export function createNode(doc: Y.Doc, opts: CreateNodeOptions): string {
  const id = opts.id ?? newId()
  const tree = readTree(doc)
  const parent = opts.parent && tree.get(opts.parent)?.kind === 'folder' ? opts.parent : ''
  doc.transact(() => {
    const m = new Y.Map<unknown>()
    m.set('kind', opts.kind)
    m.set('title', opts.title)
    m.set('parent', parent)
    m.set('order', orderBetween(tree, parent, null, null))
    m.set('trashed', false)
    m.set('created', Date.now())
    nodesMap(doc).set(id, m)
  })
  return id
}

export function renameNode(doc: Y.Doc, id: string, title: string) {
  nodesMap(doc).get(id)?.set('title', title)
}

export type DropPosition = 'before' | 'after' | 'inside'

/**
 * 移動節點。`target` 為 null 代表移到根目錄最後面。
 * 回傳 false 代表這個移動不合法（例如把資料夾移進自己的子孫）。
 * 資料夾和頁面分組排（見 children），放在另一組的節點前後時，改放到自己那一組最靠近的那一端：
 * 頁面放在資料夾旁邊 → 頁面的最前面；資料夾放在頁面旁邊 → 資料夾的最後面。
 */
export function moveNode(doc: Y.Doc, id: string, target: string | null, position: DropPosition = 'inside'): boolean {
  const tree = readTree(doc)
  const node = tree.get(id)
  if (!node) return false
  let parent: string
  let before: string | null = null
  let after: string | null = null
  if (target === null) {
    parent = ''
  } else {
    const t = tree.get(target)
    if (!t || t.id === id) return false
    if (position === 'inside') {
      if (t.kind !== 'folder') return false
      parent = t.id
    } else {
      parent = t.parent && tree.has(t.parent) ? t.parent : ''
      const sibs = children(tree, parent).filter((s) => s.id !== id && isFolderGroup(s) === isFolderGroup(node))
      const idx = sibs.findIndex((s) => s.id === t.id)
      if (idx < 0) {
        // target 在另一組
        if (isFolderGroup(node)) before = sibs.at(-1)?.id ?? null
        else after = sibs[0]?.id ?? null
      } else if (position === 'before') {
        before = sibs[idx - 1]?.id ?? null
        after = t.id
      } else {
        before = t.id
        after = sibs[idx + 1]?.id ?? null
      }
    }
  }
  if (parent && isDescendant(tree, parent, id)) return false
  const m = nodesMap(doc).get(id)!
  const order = before === null && after === null ? orderBetween(tree, parent, null, null) : orderBetween(tree, parent, before, after)
  doc.transact(() => {
    m.set('parent', parent)
    m.set('order', order)
  })
  return true
}

export function trashNode(doc: Y.Doc, id: string) {
  nodesMap(doc).get(id)?.set('trashed', true)
}

export function restoreNode(doc: Y.Doc, id: string) {
  const tree = readTree(doc)
  doc.transact(() => {
    nodesMap(doc).get(id)?.set('trashed', false)
    // 祖先還在垃圾桶裡的話，移到根目錄，免得還原後仍然看不到。
    const n = tree.get(id)
    if (n?.parent && isInTrash(tree, n.parent)) nodesMap(doc).get(id)?.set('parent', '')
  })
}

/** 永久刪除節點和它所有的子孫，回傳被刪除的 ID（呼叫端可以順便清掉文件資料）。 */
export function deleteForever(doc: Y.Doc, id: string): string[] {
  const tree = readTree(doc)
  const ids = [...tree.keys()].filter((x) => isDescendant(tree, x, id))
  doc.transact(() => ids.forEach((x) => nodesMap(doc).delete(x)))
  return ids
}

export function emptyTrash(doc: Y.Doc): string[] {
  return trashRoots(readTree(doc)).flatMap((n) => deleteForever(doc, n.id))
}

/** 依標題找節點（`[[連結]]` 用），不分大小寫，忽略垃圾桶裡的節點。 */
export function findByTitle(tree: Map<string, TreeNode>, title: string): TreeNode | undefined {
  const want = title.trim().toLocaleLowerCase()
  let best: TreeNode | undefined
  for (const n of tree.values()) {
    if (n.kind === 'folder' || n.title.trim().toLocaleLowerCase() !== want || isInTrash(tree, n.id)) continue
    if (!best || n.created < best.created) best = n
  }
  return best
}
