// Live preview：游標不在的那幾行隱藏 Markdown 標記、顯示渲染後的樣子；游標移進來就顯示原始碼。
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language'
import { EditorState, StateEffect, StateField, type Extension, type Range } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import type { SyntaxNode } from '@lezer/common'
import { lazyRefresh, lazyRefreshPlugin, lazyVersion } from './lazy'
import { defaultDiagramRenderer, type DiagramRenderer } from './diagram'
import {
  attachEmbedResizer, EMBED_RE, embedHtml, findEmbedInSource, mountEmbedIn, parseEmbed, resizeEmbedEdit, type EmbedResizeLabels, type MountEmbed,
} from './embed'
import { applyImageSize, attachImageResizer, findImageInSource, parseImageAlt, resizeImageEdit, type ImageResizeLabels, type ImageSize } from './image-size'
import { lineCard, QA_SEPARATOR } from '@share-doc/model/cards'
import { inlineTagMark, matchBreakTag, pairInlineTags, scanInlineTags } from './inline-html'
import { scanLayout } from './layout'
import { setRatios } from './layout-commands'
import { mountRendered, normalizeImageUrl, renderMarkdown } from './render'

/** 混合模式「怎麼顯示」的選項。編輯功能（`[[` 自動完成、貼上檔案、`/` 選單）不在這裡，每種編輯模式另外掛。 */
export interface LivePreviewOptions {
  diagrams?: DiagramRenderer
  /** 把圖片網址（例如 `blob:<id>`）轉成可以顯示的 URL。 */
  resolveImage?: (url: string) => Promise<string | null>
  /**
   * 自訂媒體元件（例如 GIF 播放器）：把內容掛到 `el` 上，回傳清除函式。
   * 有提供時取代預設的 `<img>`。`size` 是 `![說明|300](…)` 指定的大小（沒有指定是 null）。
   */
  mountMedia?: (el: HTMLElement, url: string, alt: string, size: ImageSize | null) => () => void
  /** 點擊連結；`wikilink` 是 `[[標題]]`。`from` 是被點的元素（`[[#t=2]]` 這種同一篇的連結要靠它找到是哪一篇）。 */
  onOpenLink?: (target: string, kind: 'url' | 'wikilink', from?: HTMLElement) => void
  /** 掛上嵌入頁面（`![[頁面]]`）的內容；沒有提供就只有外框。 */
  mountEmbed?: MountEmbed
  /** 嵌入頁面調整高度的介面文字（把手的提示、標題列的高度選單）；沒有就只有把手。 */
  embedResizeLabels?: EmbedResizeLabels
  /** 圖片把手的提示和大小選單（小、中、大、原尺寸）的文字；沒有就只有把手。 */
  imageResizeLabels?: ImageResizeLabels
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

function inTable(node: SyntaxNode | null): boolean {
  for (let n = node; n; n = n.parent) if (n.name === 'Table') return true
  return false
}

// ── Widgets ──

/** `<br>`：游標不在那一行時換成真的換行。 */
class BreakWidget extends WidgetType {
  eq() {
    return true
  }
  toDOM() {
    const span = document.createElement('span')
    span.className = 'cm-sd-br'
    span.appendChild(document.createElement('br'))
    return span
  }
  ignoreEvent() {
    return false
  }
}
const lineBreak = Decoration.replace({ widget: new BreakWidget() })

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

/** 把 `from` 那張圖片的寬度改成 `width`（拖曳把手放開、選了大小時；null = 原尺寸）。 */
function resizeImageAt(view: EditorView, from: number, width: number | null) {
  if (view.state.readOnly) return
  const line = view.state.doc.lineAt(from)
  // 只需要那一行（加上後面幾行，說明文字很少跨行）
  const end = view.state.doc.line(Math.min(view.state.doc.lines, line.number + 3)).to
  const text = view.state.doc.sliceString(line.from, end)
  const e = resizeImageEdit(text, from - line.from, width)
  if (e) view.dispatch({ changes: { from: line.from + e.from, to: line.from + e.to, insert: e.insert } })
}

class ImageWidget extends WidgetType {
  readonly alt: string
  readonly size: ImageSize | null
  constructor(
    readonly url: string,
    /** 原文的說明文字（可能帶著 `|300`）。 */
    readonly rawAlt: string,
    readonly resolve?: LivePreviewOptions['resolveImage'],
    readonly mount?: LivePreviewOptions['mountMedia'],
    readonly labels?: ImageResizeLabels,
  ) {
    super()
    const p = parseImageAlt(rawAlt)
    this.alt = p.alt
    this.size = p.size
  }
  eq(o: ImageWidget) {
    return o.url === this.url && o.rawAlt === this.rawAlt
  }
  destroy(dom: HTMLElement) {
    mediaCleanups.get(dom)?.()
    mediaCleanups.delete(dom)
  }
  /** 播放器裡的點擊、拖曳交給播放器自己處理，不要讓 CodeMirror 移動游標；調整大小的把手也是。 */
  ignoreEvent(e: Event) {
    return !!this.mount || !!(e.target as HTMLElement | null)?.closest?.('.sd-resize-handle, .sd-image-sizes')
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement('span')
    wrap.className = 'cm-sd-image'
    const box = document.createElement('span')
    box.className = 'sd-media-content'
    wrap.appendChild(box)
    const cleanups: (() => void)[] = []
    if (this.mount) {
      wrap.classList.add('cm-sd-media')
      cleanups.push(this.mount(box, this.url, this.alt, this.size))
    } else {
      const img = document.createElement('img')
      img.alt = this.alt
      img.dataset.src = this.url
      applyImageSize(img, this.size)
      box.appendChild(img)
      const fail = () => {
        wrap.classList.add('cm-sd-image-missing')
        box.textContent = `🖼 ${this.alt || this.url}`
      }
      if (this.resolve) {
        this.resolve(this.url).then((u) => (u ? (img.src = u) : fail()), fail)
      } else if (/^(https?:|data:image\/)/.test(this.url)) {
        img.src = this.url
      } else {
        fail()
      }
    }
    if (!view.state.readOnly) {
      cleanups.push(
        attachImageResizer(wrap, () => box.querySelector<HTMLElement>('img, canvas'), (w) => resizeImageAt(view, view.posAtDOM(wrap), w), {
          labels: this.labels,
          size: this.size,
        }),
      )
    }
    mediaCleanups.set(wrap, () => cleanups.forEach((c) => c()))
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

/** 把 `from` 開始的那個 `![[…]]` 的高度改成 `height`（null = 自動）。 */
function resizeEmbedAt(view: EditorView, from: number, height: number | null) {
  if (view.state.readOnly) return
  const line = view.state.doc.lineAt(from)
  const e = resizeEmbedEdit(line.text, from - line.from, height)
  if (e) view.dispatch({ changes: { from: line.from + e.from, to: line.from + e.to, insert: e.insert } })
}

/**
 * 嵌入的頁面（`![[頁面]]`）：外框和預覽一樣（embed.ts），點標題打開那一頁，點框上其他地方進入編輯，
 * 拖曳底部的把手調整高度（寫回 `|高度`），雙擊把手回到自動高度。
 */
const embedCleanups = new WeakMap<HTMLElement, () => void>()

class EmbedWidget extends WidgetType {
  constructor(
    readonly target: string,
    readonly height: number | null,
    /** 原文的長度（點標題列時游標移到原文最後面）。 */
    readonly length: number,
    readonly opts: LivePreviewOptions,
  ) {
    super()
  }
  eq(o: EmbedWidget) {
    return o.target === this.target && o.height === this.height && o.length === this.length
  }
  toDOM(view: EditorView) {
    const tpl = document.createElement('template')
    tpl.innerHTML = embedHtml({ target: this.target, height: this.height })
    const el = tpl.content.firstElementChild as HTMLElement
    el.classList.add('cm-sd-embed')
    const cleanups = [mountEmbedIn(el, this.opts.mountEmbed)]
    if (!view.state.readOnly) cleanups.push(attachEmbedResizer(el, (h) => resizeEmbedAt(view, view.posAtDOM(el), h), this.opts.embedResizeLabels))
    embedCleanups.set(el, () => cleanups.forEach((c) => c()))
    // iframe 裡的點擊不會傳到這裡；把手、高度選單自己處理。內容裡能操作的東西（嵌入的筆記裡的連結、圖片、
    // 更裡面一層的嵌入）交給它們自己；框上其他地方（標題列、說明、筆記的文字）點了都進入編輯
    el.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return
      const target = e.target as HTMLElement
      if (target.closest('.sd-embed-content :is(a, button, input, select, .sd-media, .sd-embed)')) return
      e.preventDefault()
      const link = target.closest<HTMLElement>('.sd-embed-head a[data-wikilink]')
      if (link) return this.opts.onOpenLink?.(this.target, 'wikilink', link)
      view.dispatch({ selection: { anchor: Math.min(view.posAtDOM(el) + this.length, view.state.doc.length) } })
      view.focus()
    })
    return el
  }
  destroy(dom: HTMLElement) {
    embedCleanups.get(dom)?.()
    embedCleanups.delete(dom)
  }
  /** 內容（iframe）、標題列的點擊都自己處理，不讓 CodeMirror 移動游標。 */
  ignoreEvent() {
    return true
  }
}

/**
 * 整塊渲染的區塊：版面容器（:::center、:::row…）渲染成對齊或並排的樣子，表格渲染成表格。
 * 游標移進去就換回原始碼。
 */
const renderedCleanups = new WeakMap<HTMLElement, () => void>()

class RenderedBlockWidget extends WidgetType {
  /** 建立時的延遲載入版本：裡面的程式碼語言、圖表引擎載完後要重畫。 */
  readonly lazy = lazyVersion()
  constructor(
    readonly kind: 'layout' | 'table',
    readonly source: string,
    readonly opts: LivePreviewOptions,
    readonly renderer: DiagramRenderer,
  ) {
    super()
  }
  eq(o: RenderedBlockWidget) {
    return o.kind === this.kind && o.source === this.source && o.lazy === this.lazy
  }
  toDOM(view: EditorView) {
    const box = document.createElement('div')
    box.className = `cm-sd-${this.kind}`
    box.dataset.testid = this.kind === 'layout' ? 'layout-block' : 'table-preview'
    const inner = document.createElement('div')
    inner.className = 'sd-preview'
    box.appendChild(inner)
    renderedCleanups.set(
      box,
      mountRendered(inner, renderMarkdown(this.source, this.renderer), {
        ...this.opts,
        // 拖曳欄寬：渲染的文字從這個區塊的第一行開始；唯讀的編輯器不能改
        onResizeRow: view.state.readOnly
          ? undefined
          : (line, ratios) => {
              const first = view.state.doc.lineAt(view.posAtDOM(box)).number
              const n = first + line
              if (n <= view.state.doc.lines) setRatios(view, view.state.doc.line(n).from, ratios)
            },
        // 版面容器、表格裡的圖片：從這個區塊的第一行開始找原文
        onResizeImage: view.state.readOnly
          ? undefined
          : (line, src, nth, width) => {
              const first = view.state.doc.lineAt(view.posAtDOM(box))
              const text = view.state.doc.sliceString(first.from)
              const at = findImageInSource(text, line, src, nth, normalizeImageUrl)
              if (at !== null) resizeImageAt(view, first.from + at, width)
            },
        // 版面容器裡的嵌入頁面：一樣從這個區塊的第一行開始找原文
        onResizeEmbed: view.state.readOnly
          ? undefined
          : (line, target, nth, height) => {
              const first = view.state.doc.lineAt(view.posAtDOM(box))
              const at = findEmbedInSource(view.state.doc.sliceString(first.from), line, target, nth)
              if (at !== null) resizeEmbedAt(view, first.from + at, height)
            },
      }),
    )
    // 點一下進入編輯：游標移到第一行（表格是點到的那一列）
    box.addEventListener('mousedown', (e) => {
      const target = e.target as HTMLElement
      if (target.closest('a, .sd-media, .sd-embed-content, input')) return
      e.preventDefault()
      const first = view.state.doc.lineAt(view.posAtDOM(box)).number
      let offset = 0
      const tr = this.kind === 'table' ? target.closest('tr') : null
      if (tr) {
        // 表頭是第 0 行，第 1 行是 | --- |，資料列從第 2 行開始
        const i = [...box.querySelectorAll('tr')].indexOf(tr)
        offset = i <= 0 ? 0 : i + 1
      }
      const line = view.state.doc.line(Math.min(first + offset, view.state.doc.lines))
      view.dispatch({ selection: { anchor: line.to } })
      view.focus()
    })
    return box
  }
  destroy(dom: HTMLElement) {
    renderedCleanups.get(dom)?.()
    renderedCleanups.delete(dom)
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
                Decoration.replace({ widget: new ImageWidget(href, alt, opts.resolveImage, opts.mountMedia, opts.imageResizeLabels) }).range(n.from, n.to),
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

    // 文字格式的行內標籤（<u>、<mark>、<span style="color">）：每一行各自配對；游標不在那一行時藏起標籤
    for (let pos = from; pos <= to; ) {
      const line = state.doc.lineAt(pos)
      const tags = line.text.includes('<')
        ? scanInlineTags(line.text, (i) => isInCode(syntaxTree(state).resolveInner(line.from + i, 1)))
        : []
      for (const { open, close } of pairInlineTags(tags)) {
        const a = line.from + open.to
        const b = line.from + close.from
        if (b > a) decos.push(Decoration.mark(inlineTagMark(open)).range(a, b))
        if (inactive(line.from)) {
          decos.push(hidden.range(line.from + open.from, a))
          decos.push(hidden.range(b, line.from + close.to))
        }
      }
      // `<br>`：游標不在那一行時換成換行
      if (inactive(line.from)) {
        for (let i = line.text.indexOf('<'); i >= 0; i = line.text.indexOf('<', i + 1)) {
          const end = matchBreakTag(line.text, i)
          if (end < 0) continue
          const node = syntaxTree(state).resolveInner(line.from + i, 1)
          // 正在編輯的表格顯示原文（一列一行），那裡不換行；沒在編輯的表格整個換成渲染好的樣子
          if (isInCode(node) || inTable(node)) continue
          decos.push(lineBreak.range(line.from + i, line.from + end))
          i = end - 1
        }
      }
      // 複習卡片（`問題 :: 答案`、`{{挖空}}`，規則見 @share-doc/model 的 cards.ts）：標出分隔和答案；游標不在那一行時藏起 `{{ }}`
      const card = line.text.includes('::') || line.text.includes('{{') ? lineCard(line.text) : null
      if (card && !isInCode(syntaxTree(state).resolveInner(line.from + (card.separator ?? card.clozes![0]!.from) + 1, 1))) {
        if (card.kind === 'qa') {
          const sep = line.from + card.separator!
          decos.push(Decoration.mark({ class: 'cm-sd-card-sep' }).range(sep + 1, sep + QA_SEPARATOR.length - 1))
          decos.push(Decoration.mark({ class: 'cm-sd-card-back' }).range(sep + QA_SEPARATOR.length, line.to))
        } else {
          for (const c of card.clozes!) {
            decos.push(Decoration.mark({ class: 'cm-sd-cloze' }).range(line.from + c.innerFrom, line.from + c.innerTo))
            if (inactive(line.from)) {
              decos.push(hidden.range(line.from + c.from, line.from + c.innerFrom))
              decos.push(hidden.range(line.from + c.innerTo, line.from + c.to))
            }
          }
        }
      }
      pos = line.to + 1
    }

    const text = state.doc.sliceString(from, to)

    // ![[頁面]]：游標不在那一行時換成嵌入的頁面；在那一行時顯示原文（裡面的 [[頁面]] 跟一般連結一樣）
    const embedded = new Set<number>()
    for (const m of text.matchAll(EMBED_RE)) {
      const start = from + m.index!
      if (!m[1]!.trim() || !inactive(start) || isInCode(syntaxTree(state).resolveInner(start, 1))) continue
      const { target, height } = parseEmbed(m[1]!, m[2])
      decos.push(Decoration.replace({ widget: new EmbedWidget(target, height, m[0].length, opts) }).range(start, start + m[0].length))
      embedded.add(start + 1)
    }

    // [[wikilink]]：Lezer 的 Markdown 文法沒有這個語法，用正規表達式找。
    for (const m of text.matchAll(WIKILINK)) {
      const start = from + m.index!
      const end = start + m[0].length
      if (embedded.has(start) || isInCode(syntaxTree(state).resolveInner(start, 1))) continue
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

// ── 區塊（版面容器、表格、Mermaid、程式碼圍欄）的 live preview：block 裝飾只能來自 StateField ──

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
    decos.push(Decoration.replace({ widget: new RenderedBlockWidget('layout', r.source, opts, renderer), block: true }).range(r.from, r.to))
  }
  const inReplaced = (pos: number) => replaced.some((r) => pos >= r.from && pos <= r.to)

  tree.iterate({
    enter: (ref) => {
      if (ref.name !== 'FencedCode' && ref.name !== 'Table') return
      const n = ref.node
      if (inReplaced(n.from)) return false
      const firstLine = state.doc.lineAt(n.from)
      const lastLine = state.doc.lineAt(n.to)
      for (let i = firstLine.number; i <= lastLine.number; i++) if (active.has(i)) return false

      // 表格：整塊渲染
      if (ref.name === 'Table') {
        const source = state.doc.sliceString(firstLine.from, lastLine.to)
        decos.push(
          Decoration.replace({ widget: new RenderedBlockWidget('table', source, opts, renderer), block: true }).range(firstLine.from, lastLine.to),
        )
        return false
      }

      const info = n.getChild('CodeInfo')
      const lang = info ? state.doc.sliceString(info.from, info.to).trim().toLowerCase() : ''
      if (lang === 'mermaid') {
        const text = n.getChild('CodeText')
        const source = text ? state.doc.sliceString(text.from, text.to) : ''
        decos.push(
          Decoration.replace({ widget: new MermaidWidget(source, renderer), block: true }).range(firstLine.from, lastLine.to),
        )
        return false
      }

      // 一般程式碼區塊：藏起 ``` 圍欄那兩行，程式碼照樣可以直接編輯。
      // 沒有結尾圍欄（還在打）或是空的區塊就不藏，不然整塊會看不到、點不到。
      const closed = lastLine.number > firstLine.number && /^\s{0,3}(`{3,}|~{3,})\s*$/.test(lastLine.text)
      if (closed && lastLine.number - firstLine.number >= 2) {
        decos.push(Decoration.replace({ block: true }).range(firstLine.from, firstLine.to))
        decos.push(Decoration.replace({ block: true }).range(lastLine.from, lastLine.to))
      }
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

export function livePreview(opts: LivePreviewOptions = {}): Extension[] {
  return [
    focusTracking,
    lazyRefreshPlugin,
    inlinePreview(opts),
    blockPreview(opts.diagrams ?? defaultDiagramRenderer, opts),
    events(opts),
  ]
}
