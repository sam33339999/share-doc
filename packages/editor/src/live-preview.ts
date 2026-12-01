// Live preview：游標不在的那幾行隱藏 Markdown 標記、顯示渲染後的樣子；游標移進來就顯示原始碼。
import { autocompletion, startCompletion, type Completion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete'
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language'
import { EditorState, StateEffect, StateField, type Extension, type Range } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import type { SyntaxNode } from '@lezer/common'
import { fileDrop } from './file-drop'
import { lazyRefresh, lazyRefreshPlugin, lazyVersion } from './lazy'
import { defaultDiagramRenderer, type DiagramRenderer } from './diagram'
import { scanLayout } from './layout'
import { mountRendered, renderMarkdown } from './render'

export interface LivePreviewOptions {
  diagrams?: DiagramRenderer
  /** 把圖片網址（例如 `blob:<id>`）轉成可以顯示的 URL。 */
  resolveImage?: (url: string) => Promise<string | null>
  /**
   * 自訂媒體元件（例如 GIF 播放器）：把內容掛到 `el` 上，回傳清除函式。
   * 有提供時取代預設的 `<img>`。
   */
  mountMedia?: (el: HTMLElement, url: string, alt: string) => () => void
  /** 點擊連結；`wikilink` 是 `[[標題]]`。`from` 是被點的元素（`[[#t=2]]` 這種同一篇的連結要靠它找到是哪一篇）。 */
  onOpenLink?: (target: string, kind: 'url' | 'wikilink', from?: HTMLElement) => void
  /** 貼上或拖曳檔案時呼叫，回傳要插入的 Markdown（null 代表不處理）。 */
  uploadFile?: (file: File) => Promise<string | null>
  /** `[[` 自動完成的候選：筆記和資料庫。 */
  linkCandidates?: () => LinkCandidate[]
  /** 選了資料庫之後（`[[資料庫/`），列出它的資料列標題。 */
  rowCandidates?: (dbTitle: string) => Promise<string[]> | string[]
  /** 自動完成右邊的說明文字（介面語言由呼叫端決定）。 */
  linkDetails?: { database?: string; pickRow?: string; row?: string }
}

export interface LinkCandidate {
  title: string
  kind: 'note' | 'database'
}

// ── 小工具 ──

/** 編輯器是否有焦點。沒有焦點時所有行都顯示渲染後的樣子（跟 Obsidian 一樣）。 */
export const setPreviewFocus = StateEffect.define<boolean>()
const setFocus = setPreviewFocus
const focusField = StateField.define<boolean>({
  create: () => false,
  update: (v, tr) => tr.effects.reduce((acc, e) => (e.is(setFocus) ? e.value : acc), v),
})
const focusTracking = [focusField, EditorView.focusChangeEffect.of((_state, focusing) => setFocus.of(focusing))]

function activeLines(state: EditorState): Set<number> {
  const lines = new Set<number>()
  if (!state.field(focusField, false)) return lines
  for (const r of state.selection.ranges) {
    const a = state.doc.lineAt(r.from).number
    const b = state.doc.lineAt(r.to).number
    for (let i = a; i <= b; i++) lines.add(i)
  }
  return lines
}

const hidden = Decoration.replace({})

function isInCode(node: SyntaxNode | null): boolean {
  for (let n = node; n; n = n.parent) {
    if (n.name === 'InlineCode' || n.name === 'FencedCode' || n.name === 'CodeBlock') return true
  }
  return false
}

// ── Widgets ──

class CheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean, readonly pos: number) {
    super()
  }
  eq(o: CheckboxWidget) {
    return o.checked === this.checked && o.pos === this.pos
  }
  toDOM(view: EditorView) {
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.checked = this.checked
    box.className = 'cm-sd-checkbox'
    box.setAttribute('aria-label', this.checked ? '已完成' : '未完成')
    box.addEventListener('mousedown', (e) => {
      e.preventDefault()
      view.dispatch({ changes: { from: this.pos + 1, to: this.pos + 2, insert: this.checked ? ' ' : 'x' } })
    })
    return box
  }
  ignoreEvent() {
    return true
  }
}

class BulletWidget extends WidgetType {
  eq() {
    return true
  }
  toDOM() {
    const s = document.createElement('span')
    s.className = 'cm-sd-bullet'
    s.textContent = '•'
    return s
  }
}

const mediaCleanups = new WeakMap<HTMLElement, () => void>()

class ImageWidget extends WidgetType {
  constructor(
    readonly url: string,
    readonly alt: string,
    readonly resolve?: LivePreviewOptions['resolveImage'],
    readonly mount?: LivePreviewOptions['mountMedia'],
  ) {
    super()
  }
  eq(o: ImageWidget) {
    return o.url === this.url && o.alt === this.alt
  }
  destroy(dom: HTMLElement) {
    mediaCleanups.get(dom)?.()
    mediaCleanups.delete(dom)
  }
  /** 播放器裡的點擊、拖曳交給播放器自己處理，不要讓 CodeMirror 移動游標。 */
  ignoreEvent() {
    return !!this.mount
  }
  toDOM() {
    const wrap = document.createElement('span')
    wrap.className = 'cm-sd-image'
    if (this.mount) {
      wrap.classList.add('cm-sd-media')
      mediaCleanups.set(wrap, this.mount(wrap, this.url, this.alt))
      return wrap
    }
    const img = document.createElement('img')
    img.alt = this.alt
    img.dataset.src = this.url
    wrap.appendChild(img)
    const fail = () => {
      wrap.classList.add('cm-sd-image-missing')
      wrap.textContent = `🖼 ${this.alt || this.url}`
    }
    if (this.resolve) {
      this.resolve(this.url).then((u) => (u ? (img.src = u) : fail()), fail)
    } else if (/^(https?:|data:image\/)/.test(this.url)) {
      img.src = this.url
    } else {
      fail()
    }
    return wrap
  }
}

class MermaidWidget extends WidgetType {
  /** 圖表引擎還沒載入時先畫佔位，載完要重畫。 */
  readonly lazy = lazyVersion()
  constructor(readonly source: string, readonly renderer: DiagramRenderer) {
    super()
  }
  eq(o: MermaidWidget) {
    return o.source === this.source && o.lazy === this.lazy
  }
  toDOM(view: EditorView) {
    const box = document.createElement('div')
    box.className = 'cm-sd-mermaid'
    box.dataset.testid = 'mermaid-preview'
    const r = this.renderer.render(this.source)
    if (r.ok) {
      // pele 會跳脫文字、過濾連結和樣式；CSP 也禁止 inline script，雙重保護。
      box.innerHTML = r.svg
    } else if (r.loading) {
      box.classList.add('cm-sd-mermaid-loading')
    } else {
      box.classList.add('cm-sd-mermaid-error')
      const msg = document.createElement('pre')
      msg.textContent = r.message
      box.appendChild(msg)
    }
    // 點一下就進入編輯（游標移進程式碼區塊）
    box.addEventListener('mousedown', (e) => {
      e.preventDefault()
      const pos = view.posAtDOM(box)
      const line = view.state.doc.lineAt(pos)
      view.dispatch({ selection: { anchor: Math.min(line.to, view.state.doc.length) } })
      view.focus()
    })
    return box
  }
  ignoreEvent() {
    return false
  }
}

/** 版面容器（:::center、:::row…）：整塊渲染成對齊或並排的樣子。 */
const layoutCleanups = new WeakMap<HTMLElement, () => void>()

class LayoutWidget extends WidgetType {
  /** 建立時的延遲載入版本：裡面的程式碼語言、圖表引擎載完後要重畫。 */
  readonly lazy = lazyVersion()
  constructor(readonly source: string, readonly opts: LivePreviewOptions, readonly renderer: DiagramRenderer) {
    super()
  }
  eq(o: LayoutWidget) {
    return o.source === this.source && o.lazy === this.lazy
  }
  toDOM(view: EditorView) {
    const box = document.createElement('div')
    box.className = 'cm-sd-layout'
    box.dataset.testid = 'layout-block'
    const inner = document.createElement('div')
    inner.className = 'sd-preview'
    box.appendChild(inner)
    layoutCleanups.set(box, mountRendered(inner, renderMarkdown(this.source, this.renderer), this.opts))
    // 點空白處進入編輯（游標移到容器第一行）
    box.addEventListener('mousedown', (e) => {
      if ((e.target as HTMLElement).closest('a, .sd-media, input')) return
      e.preventDefault()
      const pos = view.posAtDOM(box)
      view.dispatch({ selection: { anchor: view.state.doc.lineAt(pos).to } })
      view.focus()
    })
    return box
  }
  destroy(dom: HTMLElement) {
    layoutCleanups.get(dom)?.()
    layoutCleanups.delete(dom)
  }
  /** 連結、媒體播放器自己處理事件；其他交給上面的 mousedown。 */
  ignoreEvent() {
    return true
  }
}

// ── 行內的 live preview（ViewPlugin，只處理可視範圍） ──

const WIKILINK = /\[\[([^[\]\n|]+)(?:\|([^[\]\n]+))?\]\]/g

function buildInline(view: EditorView, opts: LivePreviewOptions): DecorationSet {
  const { state } = view
  const active = activeLines(state)
  const decos: Range<Decoration>[] = []
  const lineOf = (pos: number) => state.doc.lineAt(pos).number
  const inactive = (pos: number) => !active.has(lineOf(pos))

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter: (ref) => {
        const n = ref.node
        const name = n.name
        const heading = /^ATXHeading(\d)$/.exec(name)
        if (heading) {
          decos.push(Decoration.line({ class: `cm-sd-h cm-sd-h${heading[1]}` }).range(state.doc.lineAt(n.from).from))
          return
        }
        switch (name) {
          case 'HeaderMark': {
            if (n.parent?.name.startsWith('ATXHeading') && inactive(n.from)) {
              const end = state.doc.sliceString(n.to, n.to + 1) === ' ' ? n.to + 1 : n.to
              decos.push(hidden.range(n.from, end))
            }
            return
          }
          case 'StrongEmphasis':
            decos.push(Decoration.mark({ class: 'cm-sd-strong' }).range(n.from, n.to))
            return
          case 'Emphasis':
            decos.push(Decoration.mark({ class: 'cm-sd-em' }).range(n.from, n.to))
            return
          case 'Strikethrough':
            decos.push(Decoration.mark({ class: 'cm-sd-strike' }).range(n.from, n.to))
            return
          case 'InlineCode':
            decos.push(Decoration.mark({ class: 'cm-sd-code' }).range(n.from, n.to))
            return
          case 'EmphasisMark':
          case 'StrikethroughMark':
          case 'CodeMark':
            if (n.parent?.name !== 'FencedCode' && inactive(n.from)) decos.push(hidden.range(n.from, n.to))
            return
          case 'QuoteMark':
            decos.push(Decoration.line({ class: 'cm-sd-quote' }).range(state.doc.lineAt(n.from).from))
            if (inactive(n.from)) {
              const end = state.doc.sliceString(n.to, n.to + 1) === ' ' ? n.to + 1 : n.to
              decos.push(hidden.range(n.from, end))
            }
            return
          case 'HorizontalRule':
            decos.push(Decoration.line({ class: 'cm-sd-hr' }).range(state.doc.lineAt(n.from).from))
            if (inactive(n.from)) decos.push(hidden.range(n.from, n.to))
            return
          case 'ListMark': {
            const text = state.doc.sliceString(n.from, n.to)
            const isTask = n.nextSibling?.name === 'Task'
            if (/^[-*+]$/.test(text) && inactive(n.from) && !isTask) {
              decos.push(Decoration.replace({ widget: new BulletWidget() }).range(n.from, n.to))
            } else if (isTask && inactive(n.from)) {
              const end = state.doc.sliceString(n.to, n.to + 1) === ' ' ? n.to + 1 : n.to
              decos.push(hidden.range(n.from, end))
            }
            return
          }
          case 'TaskMarker': {
            const checked = /x/i.test(state.doc.sliceString(n.from, n.to))
            decos.push(Decoration.replace({ widget: new CheckboxWidget(checked, n.from) }).range(n.from, n.to))
            if (checked) {
              const line = state.doc.lineAt(n.from)
              if (n.to < line.to) decos.push(Decoration.mark({ class: 'cm-sd-done' }).range(n.to, line.to))
            }
            return
          }
          case 'Link': {
            const marks = n.getChildren('LinkMark')
            const url = n.getChild('URL')
            if (marks.length >= 2 && url) {
              const href = state.doc.sliceString(url.from, url.to)
              const textFrom = marks[0]!.to
              const textTo = marks[1]!.from
              if (textTo > textFrom) {
                decos.push(
                  Decoration.mark({ class: 'cm-sd-link', attributes: { 'data-href': href } }).range(textFrom, textTo),
                )
              }
              if (inactive(n.from)) {
                decos.push(hidden.range(n.from, textFrom))
                decos.push(hidden.range(textTo, n.to))
              }
            }
            return false
          }
          case 'Image': {
            const url = n.getChild('URL')
            const marks = n.getChildren('LinkMark')
            if (url && inactive(n.from)) {
              const href = state.doc.sliceString(url.from, url.to)
              const alt = marks.length >= 2 ? state.doc.sliceString(marks[0]!.to, marks[1]!.from) : ''
              decos.push(
                Decoration.replace({ widget: new ImageWidget(href, alt, opts.resolveImage, opts.mountMedia) }).range(n.from, n.to),
              )
            }
            return false
          }
          case 'FencedCode': {
            const first = state.doc.lineAt(n.from).number
            const last = state.doc.lineAt(n.to).number
            for (let i = first; i <= last; i++) {
              decos.push(Decoration.line({ class: 'cm-sd-codeblock' }).range(state.doc.line(i).from))
            }
            return false
          }
        }
        return undefined
      },
    })

    // [[wikilink]]：Lezer 的 Markdown 文法沒有這個語法，用正規表達式找。
    const text = state.doc.sliceString(from, to)
    for (const m of text.matchAll(WIKILINK)) {
      const start = from + m.index!
      const end = start + m[0].length
      if (isInCode(syntaxTree(state).resolveInner(start, 1))) continue
      const target = m[1]!.trim()
      const labelFrom = m[2] ? start + 2 + m[1]!.length + 1 : start + 2
      decos.push(
        Decoration.mark({ class: 'cm-sd-wikilink', attributes: { 'data-wikilink': target } }).range(labelFrom, end - 2),
      )
      if (inactive(start)) {
        decos.push(hidden.range(start, labelFrom))
        decos.push(hidden.range(end - 2, end))
      }
    }
  }
  return Decoration.set(decos, true)
}

function inlinePreview(opts: LivePreviewOptions) {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet
      constructor(view: EditorView) {
        this.decorations = buildInline(view, opts)
      }
      update(u: ViewUpdate) {
        if (
          u.docChanged ||
          u.viewportChanged ||
          u.selectionSet ||
          u.focusChanged ||
          u.startState.field(focusField, false) !== u.state.field(focusField, false) ||
          syntaxTree(u.startState) !== syntaxTree(u.state)
        ) {
          this.decorations = buildInline(u.view, opts)
        }
      }
    },
    { decorations: (v) => v.decorations },
  )
}

// ── 區塊（Mermaid）的 live preview：block 裝飾只能來自 StateField ──

function buildBlocks(state: EditorState, renderer: DiagramRenderer, opts: LivePreviewOptions): DecorationSet {
  const tree = ensureSyntaxTree(state, state.doc.length, 200) ?? syntaxTree(state)
  const decos: Range<Decoration>[] = []
  const active = activeLines(state)

  // 版面容器：游標不在裡面時整塊取代
  const replaced: { from: number; to: number }[] = []
  for (const r of scanLayout(state.doc.toString())) {
    const a = state.doc.lineAt(r.from).number
    const b = state.doc.lineAt(r.to).number
    let editing = false
    for (let i = a; i <= b && !editing; i++) editing = active.has(i)
    if (editing) continue
    replaced.push(r)
    decos.push(Decoration.replace({ widget: new LayoutWidget(r.source, opts, renderer), block: true }).range(r.from, r.to))
  }
  const inReplaced = (pos: number) => replaced.some((r) => pos >= r.from && pos <= r.to)

  tree.iterate({
    enter: (ref) => {
      if (ref.name !== 'FencedCode') return
      const n = ref.node
      if (inReplaced(n.from)) return false
      const info = n.getChild('CodeInfo')
      const lang = info ? state.doc.sliceString(info.from, info.to).trim().toLowerCase() : ''
      if (lang !== 'mermaid') return false
      const firstLine = state.doc.lineAt(n.from)
      const lastLine = state.doc.lineAt(n.to)
      for (let i = firstLine.number; i <= lastLine.number; i++) if (active.has(i)) return false
      const text = n.getChild('CodeText')
      const source = text ? state.doc.sliceString(text.from, text.to) : ''
      decos.push(
        Decoration.replace({ widget: new MermaidWidget(source, renderer), block: true }).range(firstLine.from, lastLine.to),
      )
      return false
    },
  })
  return Decoration.set(decos, true)
}

function blockPreview(renderer: DiagramRenderer, opts: LivePreviewOptions) {
  return StateField.define<DecorationSet>({
    create: (state) => buildBlocks(state, renderer, opts),
    update: (value, tr) =>
      tr.docChanged || tr.selection || tr.effects.some((e) => e.is(setFocus) || e.is(lazyRefresh))
        ? buildBlocks(tr.state, renderer, opts)
        : value,
    provide: (f) => EditorView.decorations.from(f),
  })
}

// ── 事件：點連結（貼上和拖曳檔案在 file-drop.ts） ──

function events(opts: LivePreviewOptions) {
  return EditorView.domEventHandlers({
    mousedown(e, view) {
      const el = (e.target as HTMLElement).closest<HTMLElement>('.cm-sd-link, .cm-sd-wikilink')
      if (!el || e.button !== 0 || !opts.onOpenLink) return false
      // 渲染後的連結（游標不在那一行）直接點就打開；正在編輯的那一行要按住 Ctrl / ⌘。
      const line = view.state.doc.lineAt(view.posAtDOM(el)).number
      if (activeLines(view.state).has(line) && !(e.ctrlKey || e.metaKey)) return false
      e.preventDefault()
      if (el.dataset.wikilink) opts.onOpenLink(el.dataset.wikilink, 'wikilink', el)
      else if (el.dataset.href) opts.onOpenLink(el.dataset.href, 'url', el)
      return true
    },
  })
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

export type WikilinkOptions = Pick<LivePreviewOptions, 'linkCandidates' | 'rowCandidates' | 'linkDetails'>

/**
 * `[[` 自動完成（筆記、資料庫、資料列）。livePreview 已經包含；原始碼、分割模式沒有 livePreview，要另外掛這個。
 * 用 language data 掛上去（而不是 override），才能和 slash 選單等其他來源並存。
 */
export function wikilinkAutocomplete(opts: WikilinkOptions): Extension[] {
  // 只建一次：autocomplete 用函式的 identity 辨認來源，每次換新的會一直停在 pending。
  const wikilinks = [{ autocomplete: wikilinkCompletion(opts) }]
  return [autocompletion(), EditorState.languageData.of(() => wikilinks)]
}

export function livePreview(opts: LivePreviewOptions = {}): Extension[] {
  return [
    focusTracking,
    lazyRefreshPlugin,
    inlinePreview(opts),
    blockPreview(opts.diagrams ?? defaultDiagramRenderer, opts),
    events(opts),
    opts.uploadFile ? fileDrop(opts.uploadFile) : [],
    wikilinkAutocomplete(opts),
  ]
}
