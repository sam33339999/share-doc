// 文字格式：把選取的文字變成粗體、斜體、底線、刪除線、行內程式碼、螢光筆、改顏色，或清除格式。
//
// - 已經有那個格式（標記就在選取範圍外面，或選取範圍的頭尾就是標記）時再按一次是拿掉
// - 選了好幾行：每一行各自包起來（Markdown 的行內格式不能跨段落），空行略過；
//   所有行都已經有那個格式才是拿掉
// - 沒有選取：插入一對標記，游標放在中間
// - 套用後選取範圍留在文字上（不含標記），可以接著套別的格式
//
// 底線、螢光筆、顏色用的 HTML 寫法見 inline-html.ts。
import { EditorSelection, Prec, type ChangeSpec, type EditorState, type SelectionRange } from '@codemirror/state'
import { keymap, type EditorView } from '@codemirror/view'

export type FormatMark = 'bold' | 'italic' | 'underline' | 'strike' | 'code' | 'highlight'

export const FORMAT_MARKS: readonly FormatMark[] = ['bold', 'italic', 'underline', 'strike', 'code', 'highlight']

const WRAP: Record<FormatMark, readonly [string, string]> = {
  bold: ['**', '**'],
  italic: ['*', '*'],
  underline: ['<u>', '</u>'],
  strike: ['~~', '~~'],
  code: ['`', '`'],
  highlight: ['<mark>', '</mark>'],
}

const COLOR_OPEN = /<span style="color:\s*[^";<>]{1,30}?\s*;?">$/
const COLOR_OPEN_AT_START = /^<span style="color:\s*[^";<>]{1,30}?\s*;?">/
const COLOR_CLOSE = '</span>'

export const colorOpenTag = (color: string) => `<span style="color: ${color}">`

/** 選取範圍拆成每一行要處理的片段（去掉頭尾空白；空的略過）。 */
function segments(state: EditorState, range: SelectionRange): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = []
  const first = state.doc.lineAt(range.from).number
  const last = state.doc.lineAt(range.to).number
  for (let n = first; n <= last; n++) {
    const line = state.doc.line(n)
    let a = Math.max(line.from, range.from)
    let b = Math.min(line.to, range.to)
    const text = state.sliceDoc(a, b)
    a += text.length - text.trimStart().length
    b -= text.length - text.trimEnd().length
    if (b > a) out.push({ from: a, to: b })
  }
  return out
}

/** 從 pos 往左、往右數連續幾個 ch。 */
function runLeft(state: EditorState, pos: number, ch: string) {
  let n = 0
  while (pos - n > 0 && state.sliceDoc(pos - n - 1, pos - n) === ch) n++
  return n
}
function runRight(state: EditorState, pos: number, ch: string, limit = state.doc.length) {
  let n = 0
  while (pos + n < limit && state.sliceDoc(pos + n, pos + n + 1) === ch) n++
  return n
}

/**
 * `*` 和 `**` 共用同一個字元：`***字***` 同時是粗體和斜體。
 * 一串 n 個 `*`：n 是 1 或 3 時包含斜體，2 或 3 時包含粗體。
 */
function starRunHas(n: number, mark: 'bold' | 'italic') {
  return mark === 'italic' ? n === 1 || n === 3 : n === 2 || n === 3
}

type Found = { kind: 'outside' | 'inside'; removes: ChangeSpec[] } | null

/** 片段 [a, b) 是不是已經有這個格式；有的話回傳拿掉它要做的修改。 */
function findMark(state: EditorState, a: number, b: number, mark: FormatMark): Found {
  const [open, close] = WRAP[mark]
  if (mark === 'bold' || mark === 'italic') {
    const size = mark === 'bold' ? 2 : 1
    const l = runLeft(state, a, '*')
    const r = runRight(state, b, '*')
    if (starRunHas(l, mark) && starRunHas(r, mark)) return { kind: 'outside', removes: [{ from: a - size, to: a }, { from: b, to: b + size }] }
    const li = runRight(state, a, '*', b)
    const ri = runLeft(state, b, '*')
    if (li < b - a && starRunHas(li, mark) && starRunHas(ri, mark))
      return { kind: 'inside', removes: [{ from: a + li - size, to: a + li }, { from: b - ri, to: b - ri + size }] }
    return null
  }
  if (state.sliceDoc(a - open.length, a) === open && state.sliceDoc(b, b + close.length) === close) {
    // `~~` 和 `` ` `` 外面如果還連著同一個字元，是別的東西（例如 ``` 或 ~~~），不算
    if (open.length > 1 || (runLeft(state, a, open) === 1 && runRight(state, b, close) === 1))
      return { kind: 'outside', removes: [{ from: a - open.length, to: a }, { from: b, to: b + close.length }] }
  }
  const text = state.sliceDoc(a, b)
  if (text.length > open.length + close.length && text.startsWith(open) && text.endsWith(close))
    return { kind: 'inside', removes: [{ from: a, to: a + open.length }, { from: b - close.length, to: b }] }
  return null
}

/** 套用修改，選取範圍保持在文字上（新插入的標記在選取範圍外面）。 */
function dispatchKeepingText(view: EditorView, changes: ChangeSpec[], ranges: readonly SelectionRange[]) {
  const set = view.state.changes(changes)
  view.dispatch({
    changes: set,
    selection: EditorSelection.create(
      ranges.map((r) => (r.empty ? EditorSelection.cursor(set.mapPos(r.head, 1)) : EditorSelection.range(set.mapPos(r.from, 1), set.mapPos(r.to, -1)))),
      view.state.selection.mainIndex,
    ),
    scrollIntoView: true,
    userEvent: 'input.format',
  })
}

/** 切換一種格式。回傳 false 代表沒有做事（唯讀）。 */
export function toggleMark(view: EditorView, mark: FormatMark): boolean {
  const { state } = view
  if (state.readOnly) return false
  const [open, close] = WRAP[mark]
  const changes: ChangeSpec[] = []
  const ranges: SelectionRange[] = []
  for (const r of state.selection.ranges) {
    if (r.empty) {
      // 沒有選取：插入一對標記，游標放中間
      changes.push({ from: r.head, insert: open + close })
      ranges.push(r)
      continue
    }
    const segs = segments(state, r)
    const found = segs.map((s) => findMark(state, s.from, s.to, mark))
    if (segs.length && found.every((f) => f)) for (const f of found) changes.push(...f!.removes)
    else segs.forEach((s, i) => !found[i] && changes.push({ from: s.from, insert: open }, { from: s.to, insert: close }))
    ranges.push(r)
  }
  if (!changes.length) return true
  if (state.selection.ranges.every((r) => r.empty)) {
    // 只有游標：游標放在新插入的一對標記中間
    const set = state.changes(changes)
    view.dispatch({
      changes: set,
      selection: EditorSelection.create(state.selection.ranges.map((r) => EditorSelection.cursor(set.mapPos(r.head, -1) + open.length))),
      userEvent: 'input.format',
    })
    return true
  }
  dispatchKeepingText(view, changes, ranges)
  return true
}

/** 片段外面（或頭尾）的顏色標籤。 */
function findColor(state: EditorState, a: number, b: number): { open: { from: number; to: number }; close: { from: number; to: number } } | null {
  const before = state.sliceDoc(Math.max(0, a - 60), a)
  const m = COLOR_OPEN.exec(before)
  if (m && state.sliceDoc(b, b + COLOR_CLOSE.length) === COLOR_CLOSE)
    return { open: { from: a - m[0].length, to: a }, close: { from: b, to: b + COLOR_CLOSE.length } }
  const text = state.sliceDoc(a, b)
  const s = COLOR_OPEN_AT_START.exec(text)
  if (s && text.endsWith(COLOR_CLOSE) && text.length > s[0].length + COLOR_CLOSE.length)
    return { open: { from: a, to: a + s[0].length }, close: { from: b - COLOR_CLOSE.length, to: b } }
  return null
}

/** 改文字顏色；`color` 是 null 時拿掉顏色。已經有顏色的換成新的顏色（不會一層包一層）。 */
export function setTextColor(view: EditorView, color: string | null): boolean {
  const { state } = view
  if (state.readOnly) return false
  const changes: ChangeSpec[] = []
  for (const r of state.selection.ranges) {
    for (const s of segments(state, r)) {
      const found = findColor(state, s.from, s.to)
      if (found && color) changes.push({ ...found.open, insert: colorOpenTag(color) })
      else if (found) changes.push(found.open, found.close)
      else if (color) changes.push({ from: s.from, insert: colorOpenTag(color) }, { from: s.to, insert: COLOR_CLOSE })
    }
  }
  if (changes.length) dispatchKeepingText(view, changes, state.selection.ranges)
  return true
}

// 清除格式：選取範圍裡面成對的標記
const STRIP: [RegExp, string][] = [
  [/<(u|mark)>([\s\S]*?)<\/\1>/g, '$2'],
  [/<span style="color:\s*[^";<>]{1,30}?\s*;?">([\s\S]*?)<\/span>/g, '$1'],
  [/\*\*([^*]+?)\*\*/g, '$1'],
  [/~~([^~]+?)~~/g, '$1'],
  [/(?<![*\\])\*([^*\s][^*]*?)\*(?!\*)/g, '$1'],
  [/(?<![`\\])`([^`]+?)`(?!`)/g, '$1'],
]

/** 清除格式：拿掉包住選取範圍的格式，和選取範圍裡面所有成對的格式標記。 */
export function clearFormat(view: EditorView): boolean {
  const { state } = view
  if (state.readOnly) return false
  const changes: ChangeSpec[] = []
  for (const r of state.selection.ranges) {
    for (const s of segments(state, r)) {
      // 外面一層一層拿掉（最多幾層，避免意外的無窮迴圈）
      let a = s.from
      let b = s.to
      for (let guard = 0; guard < 8; guard++) {
        const c = findColor(state, a, b)
        const hit = c && c.open.to === a ? c : null
        const m = FORMAT_MARKS.map((k) => findMark(state, a, b, k)).find((f) => f?.kind === 'outside')
        if (hit) {
          changes.push(hit.open, hit.close)
          a = hit.open.from
          b = hit.close.to
        } else if (m) {
          const [l, rr] = m.removes as { from: number; to: number }[]
          changes.push(l!, rr!)
          a = l!.from
          b = rr!.to
        } else break
      }
      let text = state.sliceDoc(s.from, s.to)
      const original = text
      for (let pass = 0; pass < 4; pass++) for (const [re, to] of STRIP) text = text.replace(re, to)
      if (text !== original) changes.push({ from: s.from, to: s.to, insert: text })
    }
  }
  if (!changes.length) return true
  const set = state.changes(changes)
  view.dispatch({
    changes: set,
    selection: EditorSelection.create(
      state.selection.ranges.map((r) => EditorSelection.range(set.mapPos(r.from, -1), set.mapPos(r.to, 1))),
      state.selection.mainIndex,
    ),
    userEvent: 'input.format',
  })
  return true
}

/**
 * 快捷鍵：Ctrl/⌘ + B 粗體、I 斜體、U 底線、Shift+X 刪除線、Shift+H 螢光筆、` 行內程式碼。
 * 優先順序要比預設的 keymap 高（預設的 Mod-i 是「選取上一層語法」）。
 */
export const formatKeymap = Prec.high(keymap.of([
  { key: 'Mod-b', run: (v) => toggleMark(v, 'bold') },
  { key: 'Mod-i', run: (v) => toggleMark(v, 'italic') },
  { key: 'Mod-u', run: (v) => toggleMark(v, 'underline') },
  { key: 'Mod-Shift-x', run: (v) => toggleMark(v, 'strike') },
  { key: 'Mod-Shift-h', run: (v) => toggleMark(v, 'highlight') },
  { key: 'Mod-`', run: (v) => toggleMark(v, 'code') },
]))
