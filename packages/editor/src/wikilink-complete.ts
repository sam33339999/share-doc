// `[[` 自動完成：打 `[[` 列出筆記和資料庫，選了資料庫（`[[資料庫/`）再列出它的資料列。
// `![[`（嵌入）只列出能嵌入的筆記和 HTML 頁面。
import { autocompletion, startCompletion, type Completion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete'
import { EditorState, type Extension } from '@codemirror/state'

export interface LinkCandidate {
  title: string
  kind: 'note' | 'database' | 'html'
}

export interface WikilinkOptions {
  /** `[[` 自動完成的候選：筆記和資料庫。 */
  linkCandidates?: () => LinkCandidate[]
  /** 選了資料庫之後（`[[資料庫/`），列出它的資料列標題。 */
  rowCandidates?: (dbTitle: string) => Promise<string[]> | string[]
  /** 自動完成右邊的說明文字（介面語言由呼叫端決定）。 */
  linkDetails?: { database?: string; pickRow?: string; row?: string; html?: string }
}

const sameTitle = (a: string, b: string) => a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase()

/**
 * `[[` 的自動完成，分兩步：
 * 1. 筆記和資料庫；資料庫另外有一個「資料庫/」的選項，選了接著列出它的資料列
 * 2. `[[資料庫/` 之後：那個資料庫的資料列（資料庫標題本身有 `/` 也行，每個 `/` 都試）
 */
function wikilinkCompletion(opts: WikilinkOptions) {
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    const m = ctx.matchBefore(/\[\[[^[\]\n|#]*$/)
    if (!m || !opts.linkCandidates) return null
    // 後面已經有 ]]（或 #片段]]，例如 / 選單插入的 [[#t=]]）時不再補 ]]
    const after = ctx.state.sliceDoc(ctx.pos, ctx.pos + 2)
    const closing = after === ']]' || after.startsWith('#')
    const close = (title: string) => (closing ? title : `${title}]]`)
    const query = m.text.slice(2)
    // ![[：嵌入，筆記和 HTML 頁面能嵌入（資料庫不行）
    if (m.from > 0 && ctx.state.sliceDoc(m.from - 1, m.from) === '!') {
      const options = opts.linkCandidates()
        .filter((c) => c.kind === 'html' || c.kind === 'note')
        .map((c): Completion => ({ label: c.title, type: 'note', detail: c.kind === 'html' ? opts.linkDetails?.html : undefined, apply: close(c.title) }))
      return { from: m.from + 2, options, validFor: /^[^[\]\n|#]*$/, filter: true }
    }
    const candidates = opts.linkCandidates()

    if (opts.rowCandidates) {
      for (let i = query.indexOf('/'); i !== -1; i = query.indexOf('/', i + 1)) {
        const db = candidates.find((c) => c.kind === 'database' && sameTitle(c.title, query.slice(0, i)))
        if (!db) continue
        const rows = await opts.rowCandidates(db.title)
        if (ctx.aborted) return null
        return {
          from: m.from + 2 + i + 1,
          options: [...new Set(rows.filter((r) => r.trim()))].map((title) => ({ label: title, type: 'row', detail: opts.linkDetails?.row, apply: close(title) })),
          validFor: /^[^[\]\n|#]*$/,
          filter: true,
        }
      }
    }

    const options: Completion[] = []
    for (const c of candidates) {
      if (c.kind === 'database') {
        options.push({ label: c.title, type: 'database', detail: opts.linkDetails?.database, apply: close(c.title) })
        if (opts.rowCandidates) {
          options.push({
            label: `${c.title}/`,
            type: 'database',
            detail: opts.linkDetails?.pickRow,
            boost: -1,
            apply: (view, _completion, from, to) => {
              const insert = `${c.title}/`
              view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length } })
              startCompletion(view)
            },
          })
        }
      } else options.push({ label: c.title, type: 'note', apply: close(c.title) })
    }
    // 打了 / 就重新判斷（可能要換成資料列清單）
    return { from: m.from + 2, options, validFor: /^[^[\]\n|#/]*$/, filter: true }
  }
}

/**
 * `[[` 自動完成（筆記、資料庫、資料列）。這是編輯功能，跟顯示方式（sourceMode / livePreview）無關，每種編輯模式都要掛。
 * 用 language data 掛上去（而不是 override），才能和 slash 選單等其他來源並存。
 */
export function wikilinkAutocomplete(opts: WikilinkOptions): Extension[] {
  // 只建一次：autocomplete 用函式的 identity 辨認來源，每次換新的會一直停在 pending。
  const wikilinks = [{ autocomplete: wikilinkCompletion(opts) }]
  return [autocompletion(), EditorState.languageData.of(() => wikilinks)]
}
