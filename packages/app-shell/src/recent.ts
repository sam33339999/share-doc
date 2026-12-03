// 最近開啟的文件（每個 workspace 各一份，存在 localStorage），以及快速切換（Ctrl+P）的排序。

const MAX_RECENT = 50
const key = (ws: string) => `sd:recent:${ws}`

export function getRecent(ws: string): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(key(ws)) ?? '[]') as unknown
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

/** 把 id 移到最前面。 */
export function pushRecent(ws: string, id: string) {
  const list = [id, ...getRecent(ws).filter((x) => x !== id)].slice(0, MAX_RECENT)
  localStorage.setItem(key(ws), JSON.stringify(list))
}

export interface SwitcherItem {
  id: string
  title: string
  /** 祖先資料夾，用「 / 」串起來。 */
  path: string
}

/** 比對分數：越高越前面；null 代表不符合。 */
function score(item: SwitcherItem, q: string, terms: string[]): number | null {
  const t = item.title.toLocaleLowerCase()
  if (t === q) return 100
  if (t.startsWith(q)) return 80
  if (t.includes(q)) return 60
  if (terms.length > 1 && terms.every((x) => t.includes(x))) return 50
  if (isSubsequence(q.replace(/\s+/g, ''), t)) return 30
  const p = item.path.toLocaleLowerCase()
  if (terms.every((x) => t.includes(x) || p.includes(x))) return 20
  return null
}

function isSubsequence(needle: string, hay: string): boolean {
  if (!needle) return false
  let i = 0
  for (const c of hay) {
    if (c === needle[i]) i++
    if (i === needle.length) return true
  }
  return false
}

/**
 * 快速切換的結果順序。
 * - 沒輸入：最近開過的在前面（照順序），目前這篇放最後（按 Enter 就回到上一篇），其他照標題
 * - 有輸入：標題完全相同 > 開頭相同 > 包含 > 每個詞都在標題裡 > 依序出現的字 > 標題或路徑包含每個詞；
 *   同分時最近開過的在前面，再來是標題短的
 */
/** 跟 localeCompare 一樣的順序，但快很多（上萬頁時排序是打開快速切換最花時間的地方）。 */
const collator = new Intl.Collator()

export function rankSwitcher<T extends SwitcherItem>(items: T[], query: string, recent: string[], current?: string | null): T[] {
  const order = new Map(recent.map((id, i) => [id, i]))
  const rec = (id: string) => (id === current ? Number.MAX_SAFE_INTEGER : (order.get(id) ?? Number.MAX_SAFE_INTEGER - 1))
  const byTitle = (a: T, b: T) => collator.compare(a.title, b.title)
  const q = query.trim().toLocaleLowerCase()
  if (!q) return [...items].sort((a, b) => rec(a.id) - rec(b.id) || byTitle(a, b))
  const terms = q.split(/\s+/)
  return items
    .map((item) => ({ item, s: score(item, q, terms) }))
    .filter((x): x is { item: T; s: number } => x.s !== null)
    .sort((a, b) => b.s - a.s || rec(a.item.id) - rec(b.item.id) || a.item.title.length - b.item.title.length || byTitle(a.item, b.item))
    .map((x) => x.item)
}
