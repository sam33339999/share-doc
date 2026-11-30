// 編輯器裡的 ``` 程式碼區塊上色（原始碼、混合、分割模式都有），和預覽用同一套 Shiki 顏色。
import { syntaxTree } from '@codemirror/language'
import type { Extension, Range } from '@codemirror/state'
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from '@codemirror/view'
import { highlightTokens, tokenStyle } from './code-highlight'
import { lazyRefresh, lazyRefreshPlugin } from './lazy'

/** 上色結果的快取：同一段程式碼不用每次按鍵都重新 tokenize（只有正在編輯的那一塊會變）。 */
const cache = new Map<string, { from: number; to: number; style: string }[]>()
const CACHE_LIMIT = 200

function tokenRanges(code: string, info: string) {
  const key = `${info}\u0000${code}`
  const hit = cache.get(key)
  if (hit) return hit
  const lines = highlightTokens(code, info)
  if (!lines) return null
  const out: { from: number; to: number; style: string }[] = []
  for (const line of lines) {
    for (const t of line) {
      // offset 是在整段程式碼裡的位置
      const style = tokenStyle(t)
      if (style && t.content.trim()) out.push({ from: t.offset, to: t.offset + t.content.length, style })
    }
  }
  cache.set(key, out)
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!)
  return out
}

function build(view: EditorView): DecorationSet {
  const { state } = view
  const decos: Range<Decoration>[] = []
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter: (ref) => {
        if (ref.name !== 'FencedCode') return
        const info = ref.node.getChild('CodeInfo')
        const text = ref.node.getChild('CodeText')
        if (!info || !text) return false
        const ranges = tokenRanges(state.doc.sliceString(text.from, text.to), state.doc.sliceString(info.from, info.to))
        for (const r of ranges ?? []) {
          decos.push(Decoration.mark({ class: 'sd-tok', attributes: { style: r.style } }).range(text.from + r.from, text.from + r.to))
        }
        return false
      },
    })
  }
  return Decoration.set(decos, true)
}

export function codeBlockHighlighting(): Extension {
  return [
    lazyRefreshPlugin,
    ViewPlugin.fromClass(
      class {
        decorations: DecorationSet
        constructor(view: EditorView) {
          this.decorations = build(view)
        }
        update(u: ViewUpdate) {
          if (
            u.docChanged ||
            u.viewportChanged ||
            syntaxTree(u.startState) !== syntaxTree(u.state) ||
            u.transactions.some((tr) => tr.effects.some((e) => e.is(lazyRefresh)))
          ) {
            this.decorations = build(u.view)
          }
        }
      },
      { decorations: (v) => v.decorations },
    ),
  ]
}
