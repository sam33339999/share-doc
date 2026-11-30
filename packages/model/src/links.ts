// `[[連結]]` 的解析、改名時改寫，以及資料列連結 `[[資料庫/列]]` 的查詢。
// 規則跟 Rust 的 crates/core/src/links.rs 一致：
// - `[[` 和 `]]` 之間不能有 `[`、`]` 或換行；第一個 `|` 之前是目標，後面是顯示文字
// - ``` / ~~~ 程式碼區塊裡的不算
// - 標題比對不分大小寫、去掉前後空白
// - `#` 後面是片段（`[[筆記#t=2.5]]`）；但標題本身有 `#` 的（「C#」）完全相同時優先
import * as Y from 'yjs'
import { readRow, rowIds, rowOrder, TITLE_PROP } from './database'
import { findByTitle, type TreeNode } from './tree'

export interface WikiLinkMatch {
  /** 整個 `[[...]]` 的範圍。 */
  from: number
  to: number
  /** 目標（`|` 之前，沒有 trim）的範圍與內容。 */
  targetFrom: number
  targetTo: number
  target: string
}

export const normalizeTitle = (s: string) => s.trim().toLocaleLowerCase()

/** 找出文字裡所有的 `[[ ]]` 連結（跳過程式碼區塊）。 */
export function scanWikiLinks(text: string): WikiLinkMatch[] {
  const out: WikiLinkMatch[] = []
  let fence: string | null = null
  let offset = 0
  for (const line of text.split('\n')) {
    const lineStart = offset
    offset += line.length + 1
    const t = line.trimStart()
    const marker = t.startsWith('```') ? '```' : t.startsWith('~~~') ? '~~~' : null
    if (fence === null && marker) {
      fence = marker
      continue
    }
    if (fence !== null) {
      if (marker === fence) fence = null
      continue
    }
    let i = 0
    while ((i = line.indexOf('[[', i)) !== -1) {
      const start = i + 2
      let end = -1
      for (let j = start; j < line.length; j++) {
        const c = line[j]
        if (c === ']') {
          if (line[j + 1] === ']') end = j
          break
        }
        if (c === '[') break
      }
      if (end === -1) {
        i += 1
        continue
      }
      const inner = line.slice(start, end)
      const bar = inner.indexOf('|')
      const target = bar === -1 ? inner : inner.slice(0, bar)
      if (target.trim() && bar !== 0) {
        out.push({ from: lineStart + i, to: lineStart + end + 2, targetFrom: lineStart + start, targetTo: lineStart + start + target.length, target })
      }
      i = end + 2
    }
  }
  return out
}

/** 目標拆成路徑和 `#` 後面的片段（`[[筆記#t=2.5]]`）。 */
export function splitTarget(target: string): { path: string; fragment: string | null } {
  const i = target.indexOf('#')
  return i === -1 ? { path: target, fragment: null } : { path: target.slice(0, i), fragment: target.slice(i + 1) }
}

export interface TextChange {
  from: number
  to: number
  insert: string
}

/**
 * 改名時要改寫的地方：路徑（不分大小寫）等於 oldPath 的連結，把路徑換成 newPath，
 * 保留 `#片段` 和 `|顯示文字`。回傳的變更由後往前排，可以直接依序套用。
 */
export function linkRewrites(text: string, oldPath: string, newPath: string): TextChange[] {
  const want = normalizeTitle(oldPath)
  if (!want || !newPath.trim()) return []
  const out: TextChange[] = []
  for (const m of scanWikiLinks(text)) {
    if (normalizeTitle(m.target) === want) {
      out.push({ from: m.targetFrom, to: m.targetTo, insert: newPath.trim() })
      continue
    }
    const { path, fragment } = splitTarget(m.target)
    if (fragment === null || normalizeTitle(path) !== want) continue
    out.push({ from: m.targetFrom, to: m.targetFrom + path.length, insert: newPath.trim() })
  }
  return out.reverse()
}

/** 套用 linkRewrites 的結果到 Y.Text（只改目標那一段，不影響別人同時在其他地方的編輯）。 */
export function applyTextChanges(text: Y.Text, changes: TextChange[]) {
  if (!changes.length) return
  const run = () => {
    for (const c of changes) {
      text.delete(c.from, c.to - c.from)
      text.insert(c.from, c.insert)
    }
  }
  if (text.doc) text.doc.transact(run)
  else run()
}

// ── 資料列連結 ──

export interface RowRef {
  id: string
  title: string
}

/** 資料庫裡的列（依列順序）。 */
export function rowsOf(dbDoc: Y.Doc): RowRef[] {
  return rowIds(dbDoc)
    .map((id) => ({ id, title: String(readRow(dbDoc, id)?.[TITLE_PROP] ?? ''), order: rowOrder(dbDoc, id) }))
    .sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : a.id < b.id ? -1 : 1))
    .map(({ id, title }) => ({ id, title }))
}

/** 同名的列有好幾個時，連結指向排在最前面的那個。 */
export function findRowByTitle(rows: RowRef[], title: string): RowRef | undefined {
  const want = normalizeTitle(title)
  return want ? rows.find((r) => normalizeTitle(r.title) === want) : undefined
}

/** 資料列的連結路徑：`資料庫標題/列標題`。 */
export const rowLinkPath = (dbTitle: string, rowTitle: string) => `${dbTitle.trim()}/${rowTitle.trim()}`

/**
 * `資料庫/列` 可能的拆法：資料庫標題本身也可能有 `/`，所以每個 `/` 都試，
 * 回傳左邊確實是資料庫的那些（左邊越短越前面）。
 */
export function rowLinkCandidates(tree: Map<string, TreeNode>, path: string): { db: TreeNode; rowTitle: string }[] {
  const out: { db: TreeNode; rowTitle: string }[] = []
  for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) {
    const db = findByTitle(tree, path.slice(0, i))
    const rowTitle = path.slice(i + 1)
    if (db?.kind === 'database' && rowTitle.trim()) out.push({ db, rowTitle })
  }
  return out
}

export type LinkResolution =
  | { kind: 'node'; node: TreeNode }
  | { kind: 'row'; dbId: string; rowId: string }
  /** 資料庫存在但沒有這一列：點了就新增一列。 */
  | { kind: 'missing-row'; dbId: string; rowTitle: string }
  | { kind: 'missing' }

/**
 * 解析連結路徑（不含 `#片段`）：標題完全相同的筆記或資料庫優先，其次才是 `資料庫/列`。
 * loadRows 取得某個資料庫的列（UI 要先打開它的 Doc）。
 */
export async function resolveLinkPath(
  tree: Map<string, TreeNode>,
  path: string,
  loadRows: (dbId: string) => Promise<RowRef[]>,
): Promise<LinkResolution> {
  const node = findByTitle(tree, path)
  if (node) return { kind: 'node', node }
  const candidates = rowLinkCandidates(tree, path)
  for (const c of candidates) {
    const row = findRowByTitle(await loadRows(c.db.id), c.rowTitle)
    if (row) return { kind: 'row', dbId: c.db.id, rowId: row.id }
  }
  const first = candidates[0]
  return first ? { kind: 'missing-row', dbId: first.db.id, rowTitle: first.rowTitle.trim() } : { kind: 'missing' }
}

/** 這一列是不是 `[[資料庫/列]]` 實際會連到的那個（沒有被同名的筆記或排在前面的列蓋掉）。 */
export function isRowLinkTarget(tree: Map<string, TreeNode>, dbId: string, rows: RowRef[], rowId: string): boolean {
  const db = tree.get(dbId)
  const row = rows.find((r) => r.id === rowId)
  if (!db || !row || !db.title.trim() || !row.title.trim()) return false
  if (findByTitle(tree, db.title)?.id !== dbId) return false
  if (findByTitle(tree, rowLinkPath(db.title, row.title))) return false
  return findRowByTitle(rows, row.title)?.id === rowId
}
