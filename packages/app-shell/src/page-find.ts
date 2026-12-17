// 在這一頁裡尋找（Ctrl+F／⌘F）：頁面頂端的尋找列（PageFindBar）用的邏輯。
//
// 每個模式都要找得到，所以不綁在某一種顯示方式上，直接看畫面上有什麼：
// - 有編輯器（原始碼、混合、分割的左邊、資料列正文、HTML 頁面的原始碼）：在原文裡找。CodeMirror 只畫出畫面附近的幾行，
//   所以筆數和「下一筆」要從文件內容算，不能只看 DOM；跳到某一筆 = 選取那段文字並捲過去（關掉尋找列後游標就在那裡）。
// - 沒有編輯器（預覽模式）：在渲染出來的文字裡找。
// - 兩者都沒有（資料庫、我的任務…）：在整個頁面的文字裡找。
//
// 標示一律用 CSS Custom Highlight（`::highlight(sd-find)`，樣式在 ui-kit 的 globals.css）：不用改 DOM，
// 所以混合模式裡渲染成表格、版面容器的區塊，還有分割模式右邊的預覽，都標得到。
// 跟「尋找與問答」（find.ts，找整個工作區）是兩回事。
import { EditorView } from '@codemirror/view'
import { create } from 'zustand'

interface PageFindUi {
  open: boolean
  query: string
  /** 每要求一次加一：尋找列看到變了就把焦點放回輸入框（已經開著時再按一次快捷鍵也要有反應）。 */
  focus: number
}

export const usePageFind = create<PageFindUi>(() => ({ open: false, query: '', focus: 0 }))

/** 打開尋找列。選了一小段文字（一行以內）就直接找那段文字。 */
export function openPageFind() {
  const selected = typeof getSelection === 'function' ? (getSelection()?.toString() ?? '') : ''
  const seed = selected.trim() && selected.length <= 200 && !/[\r\n]/.test(selected) ? selected : null
  usePageFind.setState((s) => ({ open: true, focus: s.focus + 1, ...(seed ? { query: seed } : {}) }))
}

/**
 * `query` 在 `text` 裡每一次出現的位置（不分大小寫、不重疊）。每一筆的長度就是 `query.length`。
 * 極少數字元轉小寫後長度會變（位置會對不上），遇到就改成區分大小寫。
 */
export function findAll(text: string, query: string, limit = Infinity): number[] {
  if (!query) return []
  let hay = text.toLowerCase()
  let needle = query.toLowerCase()
  if (hay.length !== text.length || needle.length !== query.length) {
    hay = text
    needle = query
  }
  const out: number[] = []
  for (let i = hay.indexOf(needle); i !== -1 && out.length < limit; i = hay.indexOf(needle, i + needle.length)) out.push(i)
  return out
}

// ── 渲染出來的文字 ──

/** 這些元素的開頭和結尾是「換一段」：前後的文字不會接在一起比對（「表格的上一格結尾 + 下一格開頭」不算找到）。 */
const BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'BUTTON', 'DD', 'DETAILS', 'DIV', 'DL', 'DT', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'HEADER', 'HR', 'IMG', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'SUMMARY', 'TABLE', 'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL',
])
/** 不找的地方：看不到的、不是內容的（別人游標上的名字、編輯器的提示框）、尋找列自己。 */
const SKIP = 'script, style, textarea, iframe, [data-region="find-bar"], .cm-ySelectionInfo, .cm-placeholder, .cm-tooltip, .cm-panels'
/** 段落之間放的分隔字元（不會出現在要找的字裡）。 */
const BREAK = '\u0000'
/** 一次最多標這麼多筆（打一個字母時整頁幾萬筆，全部標出來沒有意義）。 */
const MAX_RANGES = 5000

/** 空白都當成一般的空白（HTML 裡的換行、`&nbsp;` 畫面上看起來都是空白）；一個字元換一個字元，位置不變。 */
const normalize = (s: string) => s.replace(/\s/g, ' ')

/** `root` 裡畫面上的文字接成一個字串，和每個文字節點在字串裡的起點。 */
export function collectText(root: Element): { text: string; nodes: Text[]; starts: number[] } {
  const nodes: Text[] = []
  const starts: number[] = []
  let text = ''
  let pendingBreak = false
  const visit = (el: Element) => {
    for (let n = el.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 3) {
        const t = n as Text
        if (!t.data) continue
        if (pendingBreak && text) text += BREAK
        pendingBreak = false
        nodes.push(t)
        starts.push(text.length)
        text += t.data
      } else if (n.nodeType === 1) {
        const e = n as Element
        if (e.matches(SKIP)) {
          pendingBreak = true
          continue
        }
        const block = BLOCK_TAGS.has(e.tagName)
        if (block) pendingBreak = true
        visit(e)
        if (block) pendingBreak = true
      }
    }
  }
  visit(root)
  return { text, nodes, starts }
}

/** `root` 裡看得到的文字中，每一筆符合的範圍（照文件順序）。可以跨過粗體、連結這種行內的標籤。 */
export function domRanges(root: Element, query: string, limit = MAX_RANGES): Range[] {
  const q = normalize(query).replaceAll(BREAK, '')
  if (!q) return []
  const { text, nodes, starts } = collectText(root)
  const out: Range[] = []
  let a = 0
  for (const from of findAll(normalize(text), q, limit)) {
    const to = from + q.length
    while (a + 1 < nodes.length && starts[a + 1]! <= from) a++
    let b = a
    while (b + 1 < nodes.length && starts[b + 1]! < to) b++
    const start = nodes[a]!
    // 收合起來的區塊、display: none 的不算（畫面上看不到，跳過去也沒東西）
    if (start.parentElement?.checkVisibility?.() === false) continue
    const range = document.createRange()
    range.setStart(start, from - starts[a]!)
    range.setEnd(nodes[b]!, to - starts[b]!)
    out.push(range)
  }
  return out
}

// ── 找的對象 ──

export type FindTarget = { kind: 'editor'; view: EditorView; root: HTMLElement } | { kind: 'dom'; root: HTMLElement }

/**
 * 這一頁要在哪裡找。第一個是主要的（筆數、上一筆／下一筆看它）：有編輯器就是編輯器，不然是預覽，都沒有就是整個頁面。
 * 其他的（分割模式右邊的預覽）只把符合的字標出來。
 */
export function findTargets(scope: HTMLElement): FindTarget[] {
  const out: FindTarget[] = []
  for (const el of scope.querySelectorAll<HTMLElement>('.cm-editor')) {
    const view = EditorView.findFromDOM(el)
    if (view && el.checkVisibility?.() !== false) out.push({ kind: 'editor', view, root: view.contentDOM })
  }
  for (const el of scope.querySelectorAll<HTMLElement>('[data-region="preview"]')) out.push({ kind: 'dom', root: el })
  return out.length ? out : [{ kind: 'dom', root: scope }]
}

export interface PageFindState {
  /** 主要對象裡符合的筆數。 */
  count: number
  /** 目前在第幾筆（從 0 起算）；-1 = 還沒跳到任何一筆（或游標已經移到別的地方）。 */
  index: number
}

type Move = 'query' | 'next' | 'prev'

const HIGHLIGHT = 'sd-find'
const HIGHLIGHT_CURRENT = 'sd-find-current'

/** 瀏覽器的 CSS Custom Highlight（Chromium 105、Safari 17.2、Firefox 140 起有）；沒有就只跳過去、不標示。 */
function highlightRegistry(): Map<string, unknown> | null {
  const reg = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights
  return reg && typeof Highlight !== 'undefined' ? reg : null
}

function setHighlights(all: Range[], current: Range | null) {
  const reg = highlightRegistry()
  if (!reg) return
  if (all.length) reg.set(HIGHLIGHT, new Highlight(...all))
  else reg.delete(HIGHLIGHT)
  if (current) {
    const h = new Highlight(current)
    h.priority = 1
    reg.set(HIGHLIGHT_CURRENT, h)
  } else reg.delete(HIGHLIGHT_CURRENT)
}

/** 編輯器裡 [from, to) 這段文字在畫面上的範圍；還沒畫出來（在畫面外）、被渲染成別的東西（混合模式的表格）就沒有。 */
function editorRange(view: EditorView, from: number, to: number): Range | null {
  if (from < view.viewport.from || to > view.viewport.to) return null
  try {
    const a = view.domAtPos(from, 1)
    const b = view.domAtPos(to, -1)
    const range = document.createRange()
    range.setStart(a.node, a.offset)
    range.setEnd(b.node, b.offset)
    return range.collapsed ? null : range
  } catch {
    return null
  }
}

/** 最近的、會捲動的上層元素。 */
function scrollParent(el: Element | null): HTMLElement | null {
  for (let p = el?.parentElement ?? null; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY
    if ((o === 'auto' || o === 'scroll') && p.scrollHeight > p.clientHeight) return p
  }
  return null
}

/** 把這段文字捲到看得到的地方（已經看得到就不動；頂端留一點，不要被固定在上面的工具列蓋住）。 */
function reveal(range: Range) {
  const el = range.startContainer.parentElement
  const box = scrollParent(el)
  if (!box) return void el?.scrollIntoView({ block: 'center' })
  const r = range.getBoundingClientRect()
  const b = box.getBoundingClientRect()
  if (r.top >= b.top + 64 && r.bottom <= b.bottom - 24) return
  box.scrollTop += r.top - (b.top + b.height / 2)
}

/**
 * 尋找列開著的期間：算出符合的地方、標出來、跳到上一筆／下一筆。
 * 頁面內容變了（打字、換模式、換頁、編輯器捲動後畫出新的幾行）會自己重算，不會動游標和捲動位置。
 */
export class PageFinder {
  private query = ''
  /** 主要對象不是編輯器時記在這裡；編輯器的「目前這一筆」直接看它的選取範圍。 */
  private domIndex = -1
  private state: PageFindState = { count: 0, index: -1 }
  private frame = 0
  private readonly observer: MutationObserver

  /** `query`：打開時輸入框裡已經有的字（上次找的）。先標出來、算筆數，不動游標和捲動位置，按 Enter 才跳過去。 */
  constructor(
    private readonly scope: HTMLElement,
    private readonly onState: (s: PageFindState) => void,
    query = '',
  ) {
    this.observer = new MutationObserver(() => this.schedule())
    this.observer.observe(scope, { childList: true, subtree: true, characterData: true })
    this.query = query
    this.run()
  }

  setQuery(query: string) {
    if (query === this.query) return
    this.query = query
    this.domIndex = -1
    this.run('query')
  }

  next() {
    this.run('next')
  }

  prev() {
    this.run('prev')
  }

  /** 關掉尋找列時：焦點回到編輯器（游標在剛剛找到的那一筆）。 */
  focusPrimary() {
    const primary = findTargets(this.scope)[0]
    if (primary?.kind === 'editor') primary.view.focus()
  }

  destroy() {
    cancelAnimationFrame(this.frame)
    this.observer.disconnect()
    setHighlights([], null)
  }

  private schedule() {
    cancelAnimationFrame(this.frame)
    this.frame = requestAnimationFrame(() => this.run())
  }

  private emit(count: number, index: number) {
    if (count === this.state.count && index === this.state.index) return
    this.state = { count, index }
    this.onState(this.state)
  }

  private run(move?: Move) {
    cancelAnimationFrame(this.frame)
    const q = this.query
    if (!q) {
      setHighlights([], null)
      return this.emit(0, -1)
    }
    const targets = findTargets(this.scope)
    const primary = targets[0]!
    const all: Range[] = []
    let current: Range | null = null
    for (const t of targets) {
      const ranges = domRanges(t.root, q)
      if (t !== primary) {
        all.push(...ranges)
      } else if (t.kind === 'editor') {
        all.push(...ranges)
        current = this.runEditor(t.view, q, move)
      } else {
        all.push(...ranges)
        current = this.runDom(ranges, move)
      }
    }
    setHighlights(all, current)
  }

  private runEditor(view: EditorView, q: string, move?: Move): Range | null {
    const starts = findAll(view.state.doc.toString(), q)
    const sel = view.state.selection.main
    const at = (i: number) => (i >= 0 && starts[i] === sel.from && starts[i]! + q.length === sel.to ? i : -1)
    // 目前這一筆 = 剛好被選取的那一筆（在編輯器裡點到別的地方就不算了，下一筆從游標往後找）
    let index = at(starts.findIndex((s) => s >= sel.from))
    if (move && starts.length) {
      let i: number
      if (move === 'prev') {
        i = starts.findLastIndex((s) => s < sel.from)
        if (i < 0) i = starts.length - 1
      } else {
        // 打字時留在同一筆（「共」→「共編」不要跳到下一筆）；下一筆從目前這一筆的後面開始
        const after = move === 'next' && index >= 0 ? sel.to : sel.from
        i = starts.findIndex((s) => s >= after)
        if (i < 0) i = 0
      }
      const from = starts[i]!
      view.dispatch({
        selection: { anchor: from, head: from + q.length },
        effects: EditorView.scrollIntoView(from, { y: 'nearest', yMargin: 96 }),
        userEvent: 'select.search',
      })
      index = i
    }
    this.emit(starts.length, index)
    // 捲過去之後編輯器才把那幾行畫出來：畫出來時 DOM 變了會再跑一次，那時才標得到
    return index >= 0 ? editorRange(view, starts[index]!, starts[index]! + q.length) : null
  }

  private runDom(ranges: Range[], move?: Move): Range | null {
    let i = this.domIndex
    if (!ranges.length) i = -1
    else if (move === 'next' && i >= 0) i = (i + 1) % ranges.length
    else if (move === 'prev') i = (i <= 0 ? ranges.length : i) - 1
    else if (move) {
      // 從畫面上看得到的地方往下找第一筆
      const top = this.scope.getBoundingClientRect().top
      i = Math.max(0, ranges.slice(0, 2000).findIndex((r) => r.getBoundingClientRect().bottom > top))
    } else i = Math.min(i, ranges.length - 1)
    this.domIndex = i
    this.emit(ranges.length, i)
    const current = i >= 0 ? ranges[i]! : null
    if (current && move) reveal(current)
    return current
  }
}
