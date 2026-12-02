// 留言的範圍：編輯器裡標上底色（原始碼、混合、分割左邊、資料列正文都一樣），點了打開那個討論串。
// 範圍由 app-shell 從留言的相對位置算出來，用 setCommentRanges 送進來；之後的修改會跟著移動（mapping），
// app-shell 在留言或正文改變時再送一次正確的範圍。
import { StateEffect, StateField, type Extension, type Range } from '@codemirror/state'
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view'

export interface CommentRange {
  /** 討論串 ID。 */
  id: string
  from: number
  to: number
}

/** 換成這些範圍。 */
export const setCommentRanges = StateEffect.define<CommentRange[]>()
/** 目前打開的討論串（標得比較深）；null = 沒有。 */
export const setActiveComment = StateEffect.define<string | null>()

interface State {
  ranges: CommentRange[]
  active: string | null
  deco: DecorationSet
}

function build(ranges: CommentRange[], active: string | null, length: number): DecorationSet {
  const out: Range<Decoration>[] = []
  for (const r of ranges) {
    const from = Math.max(0, Math.min(r.from, length))
    const to = Math.max(from, Math.min(r.to, length))
    if (to <= from) continue
    out.push(
      Decoration.mark({
        class: r.id === active ? 'cm-sd-comment cm-sd-comment-active' : 'cm-sd-comment',
        attributes: { 'data-comment-id': r.id },
      }).range(from, to),
    )
  }
  return Decoration.set(out, true)
}

const field = StateField.define<State>({
  create: () => ({ ranges: [], active: null, deco: Decoration.none }),
  update(value, tr) {
    let { ranges, active } = value
    let changed = false
    for (const e of tr.effects) {
      if (e.is(setCommentRanges)) {
        ranges = e.value
        changed = true
      } else if (e.is(setActiveComment)) {
        active = e.value
        changed = true
      }
    }
    if (changed) return { ranges, active, deco: build(ranges, active, tr.state.doc.length) }
    if (!tr.docChanged) return value
    // 還沒收到新的範圍之前，先跟著修改移動
    const mapped = ranges.map((r) => ({ id: r.id, from: tr.changes.mapPos(r.from, 1), to: tr.changes.mapPos(r.to, -1) }))
    return { ranges: mapped, active, deco: value.deco.map(tr.changes) }
  },
  provide: (f) => EditorView.decorations.from(f, (s) => s.deco),
})

/** 目前標著的範圍（測試、找「點到的是哪個討論串」用）。 */
export const commentRangesOf = (view: EditorView) => view.state.field(field, false)?.ranges ?? []

/**
 * 留言範圍的底色。`onOpen`：點到有留言的文字時（不會擋住游標移動）。
 */
export function commentHighlights(opts: { onOpen?: (view: EditorView, id: string) => void } = {}): Extension {
  return [
    field,
    EditorView.domEventHandlers({
      click(e, view) {
        const el = (e.target as HTMLElement | null)?.closest?.<HTMLElement>('[data-comment-id]')
        if (el?.dataset.commentId && e.button === 0) opts.onOpen?.(view, el.dataset.commentId)
        return false
      },
    }),
    EditorView.baseTheme({
      '.cm-sd-comment': { backgroundColor: 'rgb(250 204 21 / 0.22)', borderBottom: '2px solid rgb(234 179 8 / 0.7)', cursor: 'pointer' },
      '.cm-sd-comment-active': { backgroundColor: 'rgb(250 204 21 / 0.45)' },
      '&dark .cm-sd-comment': { backgroundColor: 'rgb(250 204 21 / 0.16)' },
      '&dark .cm-sd-comment-active': { backgroundColor: 'rgb(250 204 21 / 0.32)' },
    }),
  ]
}
