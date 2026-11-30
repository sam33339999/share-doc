// 版面指令：右鍵選單用。全部是純文字的修改，存的還是 Markdown。
import { syntaxTree, ensureSyntaxTree } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { parseOpener, scanLayout, type Align } from './layout'

export interface Block {
  from: number
  to: number
  /** 一般區塊，或是版面容器的種類。 */
  kind: 'block' | Align | 'row'
}

/** 某個位置所在的「區塊」：版面容器優先，否則是 Markdown 的最上層區塊（段落、程式碼、清單、表格…）。 */
export function blockAt(state: EditorState, pos: number): Block | null {
  for (const r of scanLayout(state.doc.toString())) {
    if (pos >= r.from && pos <= r.to) return { from: r.from, to: r.to, kind: r.kind }
  }
  const line = state.doc.lineAt(pos)
  if (!line.text.trim()) return null
  const tree = ensureSyntaxTree(state, state.doc.length, 500) ?? syntaxTree(state)
  let node = tree.resolveInner(Math.min(line.from + Math.max(0, line.text.search(/\S/)), state.doc.length), 1)
  while (node.parent && node.parent.name !== 'Document') node = node.parent
  if (node.name === 'Document') return { from: line.from, to: line.to, kind: 'block' }
  return { from: state.doc.lineAt(node.from).from, to: state.doc.lineAt(Math.max(node.from, node.to - (node.to > node.from && state.doc.sliceString(node.to - 1, node.to) === '\n' ? 1 : 0))).to, kind: 'block' }
}

/** a 之後的下一個區塊（略過空行）。 */
export function nextBlock(state: EditorState, a: Block): Block | null {
  let n = state.doc.lineAt(a.to).number + 1
  while (n <= state.doc.lines && !state.doc.line(n).text.trim()) n++
  return n <= state.doc.lines ? blockAt(state, state.doc.line(n).from) : null
}

const text = (state: EditorState, b: Block) => state.sliceDoc(b.from, b.to)

/** 設定對齊；align 為 null 時取消對齊。 */
export function setAlign(view: EditorView, pos: number, align: Align | null): boolean {
  const { state } = view
  const b = blockAt(state, pos)
  if (!b) return false
  if (b.kind === 'left' || b.kind === 'center' || b.kind === 'right') {
    const open = state.doc.lineAt(b.from)
    const close = state.doc.lineAt(b.to)
    if (align) view.dispatch({ changes: { from: open.from, to: open.to, insert: `:::${align}` } })
    else
      view.dispatch({
        changes: [
          { from: open.from, to: Math.min(open.to + 1, state.doc.length) },
          { from: Math.max(close.from - 1, 0), to: close.to },
        ],
      })
    return true
  }
  if (!align) return false
  view.dispatch({ changes: [{ from: b.from, insert: `:::${align}\n` }, { from: b.to, insert: '\n:::' }] })
  return true
}

/** 跟下一個區塊並排（已經是並排時，把下一個區塊加成新的一欄）。 */
export function joinWithNext(view: EditorView, pos: number): boolean {
  const { state } = view
  const a = blockAt(state, pos)
  if (!a) return false
  const n = nextBlock(state, a)
  if (!n) return false
  if (a.kind === 'row') {
    const close = state.doc.lineAt(a.to)
    view.dispatch({ changes: [{ from: close.from, insert: `|||\n${text(state, n)}\n` }, { from: a.to, to: n.to }] })
  } else if (n.kind === 'row') {
    const open = state.doc.lineAt(n.from)
    view.dispatch({ changes: [{ from: a.from, to: n.from }, { from: open.to, insert: `\n${text(state, a)}\n|||` }] })
  } else {
    view.dispatch({ changes: { from: a.from, to: n.to, insert: `:::row\n${text(state, a)}\n|||\n${text(state, n)}\n:::` } })
  }
  return true
}

/** 取消並排：每一欄變回一般的區塊，中間空一行。 */
export function splitRow(view: EditorView, pos: number): boolean {
  const { state } = view
  const b = blockAt(state, pos)
  if (!b || b.kind !== 'row') return false
  const lines = text(state, b).split('\n')
  const inner = lines.slice(1, -1).map((l) => (/^\|\|\|[ \t]*$/.test(l) ? '' : l))
  view.dispatch({ changes: { from: b.from, to: b.to, insert: inner.join('\n') } })
  return true
}

/** 設定並排的欄寬比例，例如 [1, 2]。全部一樣時寫成 `:::row`。 */
export function setRatios(view: EditorView, pos: number, ratios: number[]): boolean {
  const { state } = view
  const b = blockAt(state, pos)
  if (!b || b.kind !== 'row') return false
  const open = state.doc.lineAt(b.from)
  const same = ratios.every((r) => r === ratios[0])
  view.dispatch({ changes: { from: open.from, to: open.to, insert: same ? ':::row' : `:::row ${ratios.join(' ')}` } })
  return true
}

/** 並排有幾欄、目前的比例（給選單顯示）。 */
export function rowInfo(state: EditorState, pos: number): { columns: number; ratios: number[] } | null {
  const b = blockAt(state, pos)
  if (!b || b.kind !== 'row') return null
  const lines = text(state, b).split('\n')
  let depth = 0
  let columns = 1
  for (const l of lines.slice(1, -1)) {
    if (parseOpener(l)) depth++
    else if (/^:::[ \t]*$/.test(l)) depth--
    else if (depth === 0 && /^\|\|\|[ \t]*$/.test(l)) columns++
  }
  return { columns, ratios: parseOpener(lines[0]!)?.ratios ?? [] }
}
