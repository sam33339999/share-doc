// 預覽模式（以及混合模式裡的版面容器）用的 Markdown → HTML。
// markdown-it 關閉原始 HTML（html: false），使用者寫的 HTML 一律跳脫；Mermaid 的 SVG 來自 pele（會過濾危險內容）。
import MarkdownIt from 'markdown-it'
import { highlightHtml } from './code-highlight'
import { defaultDiagramRenderer, type DiagramRenderer } from './diagram'
import { parseLayoutTree, type LayoutNode } from './layout'

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

function createMd(diagrams: DiagramRenderer) {
  // highlight 回傳空字串時 markdown-it 會自己跳脫原文（文法還沒載入、或不認得的語言）
  const md = new MarkdownIt({ html: false, linkify: true, breaks: true, typographer: false, highlight: highlightHtml })

  // ```mermaid → SVG
  const fence = md.renderer.rules.fence!
  md.renderer.rules.fence = (tokens, idx, opts, env, self) => {
    const t = tokens[idx]!
    if (t.info.trim().toLowerCase() === 'mermaid') {
      const r = diagrams.render(t.content.replace(/\n$/, ''))
      const line = t.attrGet('data-line')
      const attr = line !== null ? ` data-line="${line}"` : ''
      if (r.ok) return `<div class="sd-mermaid" data-testid="preview-mermaid"${attr}>${r.svg}</div>\n`
      if (r.loading) return `<div class="sd-mermaid sd-mermaid-loading"${attr}></div>\n`
      return `<div class="sd-mermaid sd-mermaid-error"${attr}><pre>${escapeHtml(r.message)}</pre></div>\n`
    }
    return fence(tokens, idx, opts, env, self)
  }

  // 圖片：先放一個佔位元素，由呼叫端掛上真正的媒體元件（blob 圖片、GIF 播放器）
  md.renderer.rules.image = (tokens, idx) => {
    const t = tokens[idx]!
    const src = String(t.attrGet('src') ?? '')
    const alt = String(t.children?.map((c) => c.content).join('') ?? t.content)
    return `<span class="sd-media" data-src="${escapeHtml(src)}" data-alt="${escapeHtml(alt)}"></span>`
  }

  // 外部連結：交給呼叫端（點擊時打開系統瀏覽器）
  md.renderer.rules.link_open = (tokens, idx, opts, _env, self) => {
    const t = tokens[idx]!
    t.attrSet('class', 'sd-link')
    t.attrSet('rel', 'noopener noreferrer')
    return self.renderToken(tokens, idx, opts)
  }

  // [[wikilink]] 與 [[目標|別名]]
  md.inline.ruler.before('link', 'wikilink', (state, silent) => {
    const src = state.src.slice(state.pos)
    const m = /^\[\[([^[\]\n|]+)(?:\|([^[\]\n]+))?\]\]/.exec(src)
    if (!m) return false
    if (!silent) {
      const target = m[1]!.trim()
      const tok = state.push('html_inline', '', 0)
      tok.content = `<a class="sd-wikilink" href="#" data-wikilink="${escapeHtml(target)}">${escapeHtml((m[2] ?? m[1])!.trim())}</a>`
    }
    state.pos += m[0].length
    return true
  })

  // 每個區塊標上它在原文的行號（data-line），給分割模式的捲動同步用
  md.core.ruler.push('source_lines', (state) => {
    const offset = (state.env as { lineOffset?: number }).lineOffset ?? 0
    for (const t of state.tokens) {
      if (t.map && t.level === 0 && (t.nesting === 1 || (t.nesting === 0 && t.block))) t.attrSet('data-line', String(t.map[0] + offset))
    }
  })

  // 待辦清單：「- [ ] 文字」「- [x] 文字」
  md.core.ruler.after('inline', 'tasks', (state) => {
    const tokens = state.tokens
    for (let i = 2; i < tokens.length; i++) {
      const inline = tokens[i]!
      if (inline.type !== 'inline' || tokens[i - 1]!.type !== 'paragraph_open' || tokens[i - 2]!.type !== 'list_item_open') continue
      const m = /^\[([ xX])\][ \t]/.exec(inline.content)
      const first = inline.children?.[0]
      if (!m || !first || first.type !== 'text') continue
      first.content = first.content.slice(m[0].length)
      const box = new state.Token('html_inline', '', 0)
      const checked = m[1] !== ' '
      box.content = `<input type="checkbox" class="sd-task" disabled${checked ? ' checked' : ''}> `
      inline.children!.unshift(box)
      tokens[i - 2]!.attrJoin('class', checked ? 'sd-task-item sd-task-done' : 'sd-task-item')
    }
  })
  return md
}

type Md = ReturnType<typeof createMd>
const cache = new WeakMap<DiagramRenderer, Md>()

function renderNodes(nodes: LayoutNode[], md: Md): string {
  return nodes
    .map((n) => {
      const line = n.line !== undefined ? ` data-line="${n.line}"` : ''
      if (n.type === 'md') return md.render(n.text, { lineOffset: n.line ?? 0 })
      if (n.type === 'align') return `<div class="sd-align sd-align-${n.align}" data-align="${n.align}"${line}>${renderNodes(n.children, md)}</div>`
      if (n.type === 'block') return `<div class="sd-block"${line}>${renderNodes(n.children, md)}</div>`
      const cols = n.columns
        .map((c, i) => `<div class="sd-col" style="flex: ${n.ratios[i] ?? 1} 1 0">${renderNodes(c, md)}</div>`)
        .join('')
      return `<div class="sd-row" data-columns="${n.columns.length}"${line}>${cols}</div>`
    })
    .join('')
}

/** Markdown（含版面容器）→ HTML。 */
export function renderMarkdown(text: string, diagrams: DiagramRenderer = defaultDiagramRenderer): string {
  let md = cache.get(diagrams)
  if (!md) cache.set(diagrams, (md = createMd(diagrams)))
  return renderNodes(parseLayoutTree(text), md)
}

export interface MountOptions {
  mountMedia?: (el: HTMLElement, url: string, alt: string) => () => void
  onOpenLink?: (target: string, kind: 'url' | 'wikilink', from?: HTMLElement) => void
  /**
   * 拖曳並排區塊之間的分隔線調整欄寬：放開時回報那個 `:::row` 在渲染的文字裡是第幾行（從 0 開始）和新的比例。
   * 沒有提供（唯讀）就不顯示分隔線。
   */
  onResizeRow?: (line: number, ratios: number[]) => void
}

/** 每一欄最少佔多少（拖曳時）。 */
const MIN_COLUMN = 0.1

/** 在並排的欄之間放可以拖曳的分隔線。 */
function addRowResizers(el: HTMLElement, onResize: (line: number, ratios: number[]) => void): () => void {
  const cleanups: (() => void)[] = []
  for (const row of el.querySelectorAll<HTMLElement>('.sd-row[data-line]')) {
    const cols = [...row.children].filter((c): c is HTMLElement => c instanceof HTMLElement && c.classList.contains('sd-col'))
    if (cols.length < 2) continue
    row.classList.add('sd-resizable')
    cols.slice(0, -1).forEach((col, i) => {
      const handle = document.createElement('div')
      handle.className = 'sd-col-resizer'
      handle.setAttribute('role', 'separator')
      handle.setAttribute('aria-orientation', 'vertical')
      handle.dataset.testid = 'row-resizer'
      col.after(handle)
      const down = (e: PointerEvent) => {
        if (e.button !== 0) return
        e.preventDefault() // 不要觸發 mousedown（混合模式點區塊會進入編輯）
        e.stopPropagation()
        handle.setPointerCapture(e.pointerId)
        const start = cols.map((c) => c.getBoundingClientRect().width)
        const widths = [...start]
        const pair = start[i]! + start[i + 1]!
        const total = widths.reduce((a, b) => a + b, 0)
        const startX = e.clientX
        row.classList.add('sd-resizing')
        const move = (ev: PointerEvent) => {
          const min = total * MIN_COLUMN
          const left = Math.min(pair - min, Math.max(min, start[i]! + ev.clientX - startX))
          widths[i] = left
          widths[i + 1] = pair - left
          cols.forEach((c, k) => (c.style.flex = `${widths[k]} 1 0`))
        }
        const up = () => {
          handle.removeEventListener('pointermove', move)
          handle.removeEventListener('pointerup', up)
          handle.removeEventListener('pointercancel', up)
          row.classList.remove('sd-resizing')
          onResize(Number(row.dataset.line), widths.map((w) => (w / total) * 100))
        }
        handle.addEventListener('pointermove', move)
        handle.addEventListener('pointerup', up)
        handle.addEventListener('pointercancel', up)
      }
      handle.addEventListener('pointerdown', down)
      cleanups.push(() => handle.removeEventListener('pointerdown', down))
    })
  }
  return () => cleanups.forEach((c) => c())
}

/** 把渲染好的 HTML 放進元素，掛上媒體元件並處理連結點擊。回傳清除函式。 */
export function mountRendered(el: HTMLElement, html: string, opts: MountOptions): () => void {
  el.innerHTML = html
  const cleanups: (() => void)[] = []
  for (const m of el.querySelectorAll<HTMLElement>('.sd-media')) {
    const src = m.dataset.src ?? ''
    const alt = m.dataset.alt ?? ''
    if (opts.mountMedia) cleanups.push(opts.mountMedia(m, src, alt))
    else if (/^(https?:|data:image\/)/.test(src)) {
      const img = document.createElement('img')
      img.src = src
      img.alt = alt
      m.appendChild(img)
    }
  }
  const onClick = (e: MouseEvent) => {
    const a = (e.target as HTMLElement).closest('a')
    if (!a) return
    e.preventDefault()
    if (a.dataset.wikilink) opts.onOpenLink?.(a.dataset.wikilink, 'wikilink', a)
    else if (a.getAttribute('href')) opts.onOpenLink?.(a.getAttribute('href')!, 'url', a)
  }
  el.addEventListener('click', onClick)
  if (opts.onResizeRow) cleanups.push(addRowResizers(el, opts.onResizeRow))
  return () => {
    el.removeEventListener('click', onClick)
    cleanups.forEach((c) => c())
  }
}
