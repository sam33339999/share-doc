// 預覽模式（以及混合模式裡的版面容器）用的 Markdown → HTML。
// markdown-it 關閉原始 HTML（html: false），使用者寫的 HTML 一律跳脫；Mermaid 的 SVG 來自 pele（會過濾危險內容）。
// 例外是文字格式的幾個行內標籤（<u>、<mark>、<span style="color">，見 inline-html.ts）：認得、而且同一行裡成對的，
// 由我們重新產生乾淨的 HTML，其他照樣跳脫。
import MarkdownIt from 'markdown-it'
import type { Token } from 'markdown-it'
import { highlightHtml } from './code-highlight'
import { defaultDiagramRenderer, type DiagramRenderer } from './diagram'
import { attachEmbedResizer, EMBED_AT, embedHtml, mountEmbedIn, parseEmbed, type Embed, type EmbedResizeLabels, type MountEmbed } from './embed'
import { applyImageSize, attachImageResizer, parseImageAlt, type ImageResizeLabels, type ImageSize } from './image-size'
import { lineCard, QA_SEPARATOR } from '@share-doc/model/cards'
import { inlineTagHtml, matchBreakTag, matchInlineTag, pairInlineTags, type InlineTag } from './inline-html'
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
      const source = t.content.replace(/\n$/, '')
      const r = diagrams.render(source)
      const line = t.attrGet('data-line')
      // data-source：圖表的原始碼（畫成 SVG 之後就看不到了；複製、插入這個圖表時用，見 code-actions.ts）
      const attr = ` data-source="${escapeHtml(source)}"${line !== null ? ` data-line="${line}"` : ''}`
      if (r.ok) return `<div class="sd-mermaid" data-testid="preview-mermaid"${attr}>${r.svg}</div>\n`
      if (r.loading) return `<div class="sd-mermaid sd-mermaid-loading"${attr}></div>\n`
      return `<div class="sd-mermaid sd-mermaid-error"${attr}><pre>${escapeHtml(r.message)}</pre></div>\n`
    }
    return fence(tokens, idx, opts, env, self)
  }

  // 圖片：先放一個佔位元素，由呼叫端掛上真正的媒體元件（blob 圖片、GIF 播放器）。
  // 說明文字後面的 `|300` 是大小；data-line、data-nth 讓拖曳調整大小時找得到原文裡是哪一張
  md.renderer.rules.image = (tokens, idx) => {
    const t = tokens[idx]!
    const src = String(t.attrGet('src') ?? '')
    const { alt, size } = parseImageAlt(String(t.children?.map((c) => c.content).join('') ?? t.content))
    const pos = t.attrGet('data-line') !== null ? ` data-line="${t.attrGet('data-line')}" data-nth="${t.attrGet('data-nth')}"` : ''
    const dims = size ? ` data-width="${size.width}"${size.height ? ` data-height="${size.height}"` : ''}` : ''
    return `<span class="sd-media" data-src="${escapeHtml(src)}" data-alt="${escapeHtml(alt)}"${dims}${pos}></span>`
  }
  md.core.ruler.after('inline', 'image_lines', (state) => {
    const offset = (state.env as { lineOffset?: number }).lineOffset ?? 0
    const seen = new Map<string, number>()
    // 表格儲存格的 inline 沒有行號，用所在那一列（tr）的；同一列的圖片從那一行開始依序找得到
    let row: number | null = null
    for (const t of state.tokens) {
      if (t.type === 'tr_open') row = t.map ? t.map[0] : null
      if (t.type !== 'inline') continue
      const start = t.map ? t.map[0] : row
      if (start === null) continue
      const line = start + offset
      for (const c of t.children ?? []) {
        if (c.type !== 'image' && c.type !== 'sd_embed') continue
        const key = c.type === 'image' ? `${line} ${c.attrGet('src') ?? ''}` : `${line} embed ${(c.meta as { embed: Embed }).embed.target}`
        const nth = seen.get(key) ?? 0
        seen.set(key, nth + 1)
        c.attrSet('data-line', String(line))
        c.attrSet('data-nth', String(nth))
      }
    }
  })

  // 外部連結：交給呼叫端（點擊時打開系統瀏覽器）
  md.renderer.rules.link_open = (tokens, idx, opts, _env, self) => {
    const t = tokens[idx]!
    t.attrSet('class', 'sd-link')
    t.attrSet('rel', 'noopener noreferrer')
    return self.renderToken(tokens, idx, opts)
  }

  // ![[頁面]]、![[頁面|高度]]：嵌入頁面（外框見 embed.ts，內容由呼叫端的 mountEmbed 掛上）
  md.inline.ruler.before('image', 'wikiembed', (state, silent) => {
    if (state.src.charCodeAt(state.pos) !== 0x21 /* ! */) return false
    const m = EMBED_AT.exec(state.src.slice(state.pos))
    if (!m || !m[1]!.trim()) return false
    if (!silent) state.push('sd_embed', '', 0).meta = { embed: parseEmbed(m[1]!, m[2]) }
    state.pos += m[0].length
    return true
  })
  // data-line、data-nth 讓拖曳調整高度時找得到原文裡是哪一個（image_lines 會標上）
  md.renderer.rules.sd_embed = (tokens, idx) => {
    const t = tokens[idx]!
    const pos = t.attrGet('data-line') !== null ? ` data-line="${t.attrGet('data-line')}" data-nth="${t.attrGet('data-nth')}"` : ''
    return embedHtml((t.meta as { embed: Embed }).embed, pos)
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

  // 文字格式的行內標籤：先全部認出來，再在每一行裡配對；沒配對到的照原文顯示
  md.inline.ruler.before('autolink', 'sd_inline_tag', (state, silent) => {
    if (state.src.charCodeAt(state.pos) !== 0x3c /* < */) return false
    const tag = matchInlineTag(state.src, state.pos)
    if (!tag) return false
    if (!silent) {
      const tok = state.push('sd_tag', '', 0)
      tok.meta = { tag, paired: false }
      tok.content = state.src.slice(tag.from, tag.to)
    }
    state.pos = tag.to
    return true
  })
  md.core.ruler.after('inline', 'sd_inline_tag_pairs', (state) => {
    for (const t of state.tokens) {
      if (t.type !== 'inline' || !t.children) continue
      let line: Token[] = []
      const flush = () => {
        const byTag = new Map<InlineTag, Token>(line.map((x) => [(x.meta as { tag: InlineTag }).tag, x]))
        for (const p of pairInlineTags([...byTag.keys()])) {
          for (const tag of [p.open, p.close]) (byTag.get(tag)!.meta as { paired: boolean }).paired = true
        }
        line = []
      }
      for (const c of t.children) {
        if (c.type === 'softbreak' || c.type === 'hardbreak') flush()
        else if (c.type === 'sd_tag') line.push(c)
      }
      flush()
    }
  })
  md.renderer.rules.sd_tag = (tokens, idx) => {
    const t = tokens[idx]!
    const { tag, paired } = t.meta as { tag: InlineTag; paired: boolean }
    return paired ? inlineTagHtml(tag) : escapeHtml(t.content)
  }

  // 複習卡片（`問題 :: 答案`、`{{挖空}}`，規則見 @share-doc/model 的 cards.ts）：標出分隔和要回想的答案。表格裡的不算
  const tableCells = new WeakSet<Token[]>()
  md.core.ruler.before('inline', 'sd_card_cells', (state) => {
    state.tokens.forEach((t, i) => {
      const prev = state.tokens[i - 1]?.type
      if (t.type === 'inline' && t.children && (prev === 'td_open' || prev === 'th_open')) tableCells.add(t.children)
    })
  })
  // `<br>`（`<br/>`、`<br />`）是換行（見 inline-html.ts）
  md.inline.ruler.before('autolink', 'sd_break', (state, silent) => {
    if (state.src.charCodeAt(state.pos) !== 0x3c /* < */) return false
    const end = matchBreakTag(state.src, state.pos)
    if (end < 0) return false
    if (!silent) state.push('hardbreak', 'br', 0)
    state.pos = end
    return true
  })
  md.inline.ruler.before('emphasis', 'sd_card', (state, silent) => {
    const ch = state.src.charCodeAt(state.pos)
    if ((ch !== 0x3a /* : */ && ch !== 0x7b /* { */) || tableCells.has(state.tokens)) return false
    const start = state.src.lastIndexOf('\n', state.pos - 1) + 1
    const end = state.src.indexOf('\n', state.pos)
    const card = lineCard(state.src.slice(start, end < 0 ? undefined : end))
    const at = state.pos - start
    if (card?.kind === 'qa' && card.separator === at - 1) {
      if (!silent) state.push('html_inline', '', 0).content = '<span class="sd-card-sep">::</span>'
      state.pos += QA_SEPARATOR.length - 2
      return true
    }
    const cloze = card?.kind === 'cloze' ? card.clozes!.find((c) => c.from === at) : undefined
    if (!cloze) return false
    if (!silent) state.push('html_inline', '', 0).content = `<span class="sd-cloze">${escapeHtml(state.src.slice(start + cloze.innerFrom, start + cloze.innerTo))}</span>`
    state.pos = start + cloze.to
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

/** 原文裡的圖片網址 → 跟渲染結果的 data-src 一樣的寫法（markdown-it 會把網址正規化）。 */
let plainMd: ReturnType<typeof createPlainMd> | null = null
const createPlainMd = () => new MarkdownIt()
export function normalizeImageUrl(url: string): string {
  plainMd ??= createPlainMd()
  return plainMd.normalizeLink(url)
}

export interface MountOptions {
  /** 掛上媒體元件；`size` 是 `![說明|300](…)` 指定的大小（沒有指定是 null）。 */
  mountMedia?: (el: HTMLElement, url: string, alt: string, size: ImageSize | null) => () => void
  onOpenLink?: (target: string, kind: 'url' | 'wikilink', from?: HTMLElement) => void
  /**
   * 拖曳並排區塊之間的分隔線調整欄寬：放開時回報那個 `:::row` 在渲染的文字裡是第幾行（從 0 開始）和新的比例。
   * 沒有提供（唯讀）就不顯示分隔線。
   */
  onResizeRow?: (line: number, ratios: number[]) => void
  /**
   * 拖曳圖片右下角調整寬度：放開時回報圖片所在的段落在渲染的文字裡是第幾行（從 0 開始）、網址、
   * 是那一行裡第幾張同網址的圖片，和新的寬度。原文用 `findImageInSource` 找。沒有提供（唯讀）就沒有把手。
   */
  onResizeImage?: (line: number, src: string, nth: number, width: number | null) => void
  /** 圖片把手的提示和大小選單的文字；沒有就只有把手、沒有大小選單。 */
  imageResizeLabels?: ImageResizeLabels
  /** 掛上嵌入頁面（`![[頁面]]`）的內容；沒有提供就只有外框。 */
  mountEmbed?: MountEmbed
  /**
   * 拖曳嵌入頁面底部的把手調整高度：放開時回報它所在的段落在渲染的文字裡是第幾行（從 0 開始）、目標、
   * 是那一行裡第幾個同目標的嵌入，和新的高度（null = 雙擊回到自動高度）。原文用 `findEmbedInSource` 找。沒有提供（唯讀）就沒有把手。
   */
  onResizeEmbed?: (line: number, target: string, nth: number, height: number | null) => void
  /** 嵌入頁面調整高度的介面文字（把手的提示、標題列的高度選單）；沒有就只有把手。 */
  embedResizeLabels?: EmbedResizeLabels
}

/** 每一欄最少佔多少（拖曳時）。 */
const MIN_COLUMN = 0.1

/** 在並排的欄之間放可以拖曳的分隔線。 */
function addRowResizers(root: HTMLElement, onResize: (line: number, ratios: number[]) => void): () => void {
  const cleanups: (() => void)[] = []
  for (const row of withSelf(root, '.sd-row[data-line]')) {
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

/** `root` 自己（符合的話）和裡面所有符合 `selector` 的元素，照文件順序。 */
function withSelf(root: Element, selector: string): HTMLElement[] {
  const inner = [...root.querySelectorAll<HTMLElement>(selector)]
  return root.matches(selector) ? [root as HTMLElement, ...inner] : inner
}

/** 原文位置的屬性：前面多一行、少一行就全部跟著變，比對區塊內容時不算它們。 */
const POSITION_ATTRS = ['data-line', 'data-nth'] as const
const POSITION_RE = / data-(?:line|nth)="\d+"/g
const blockKey = (n: Node) => (n instanceof Element ? n.outerHTML.replace(POSITION_RE, '') : `#${n.nodeType}:${n.textContent}`)
const mediaKey = (m: HTMLElement) => [m.dataset.src, m.dataset.alt, m.dataset.width, m.dataset.height].join('\u0000')

/** 把 `from` 的位置屬性抄到 `to`（同樣的區塊、原文位置不同）。 */
function copyPositions(from: Element, to: Element) {
  for (const a of POSITION_ATTRS) {
    const v = from.getAttribute(a)
    if (v === null) to.removeAttribute(a)
    else if (to.getAttribute(a) !== v) to.setAttribute(a, v)
  }
}

/** 沿用舊的區塊：把新渲染的位置屬性抄過去。結構對不上就回傳 false（改用新的）。 */
function syncPositions(old: Node, fresh: Node): boolean {
  if (!(old instanceof Element) || !(fresh instanceof Element)) return true
  const sel = '[data-line], [data-nth]'
  // 媒體元件、嵌入頁面自己畫的內容不算
  const a = withSelf(old, sel).filter((e) => !e.parentElement?.closest('.sd-media-content, .sd-embed-content'))
  const b = withSelf(fresh, sel)
  if (a.length !== b.length) return false
  a.forEach((e, i) => copyPositions(b[i]!, e))
  return true
}

export interface PreviewMount {
  /** 換成新的 HTML：內容沒變的區塊、圖片留著不動，只換掉有變的部分。 */
  update(html: string): void
  destroy(): void
}

/**
 * 在元素裡維護渲染好的預覽，掛上媒體元件並處理連結點擊。
 * 每次 update 只換掉內容有變的頂層區塊；換掉的區塊裡如果有同樣的圖片（網址、說明、大小都一樣），
 * 把已經載好的圖片元件搬到新的區塊，打字時預覽才不會整片閃爍、圖片也不會重新載入。
 */
export function createPreviewMount(el: HTMLElement, opts: MountOptions): PreviewMount {
  const keys = new Map<Node, string>()
  const blockCleanups = new Map<Node, () => void>()
  const mediaCleanups = new Map<HTMLElement, () => void>()
  const embedCleanups = new Map<HTMLElement, () => void>()
  let last: string | null = null

  const mountMedia = (m: HTMLElement) => {
    const src = m.dataset.src ?? ''
    const alt = m.dataset.alt ?? ''
    const size: ImageSize | null = m.dataset.width ? { width: Number(m.dataset.width), height: m.dataset.height ? Number(m.dataset.height) : null } : null
    const cleanups: (() => void)[] = []
    // 媒體元件掛在裡面一層，拖曳把手放在外面（React root 會管理自己裡面的子元素）
    const box = document.createElement('span')
    box.className = 'sd-media-content'
    m.appendChild(box)
    if (opts.mountMedia) cleanups.push(opts.mountMedia(box, src, alt, size))
    else if (/^(https?:|data:image\/)/.test(src)) {
      const img = document.createElement('img')
      img.src = src
      img.alt = alt
      applyImageSize(img, size)
      box.appendChild(img)
    }
    const { onResizeImage } = opts
    if (onResizeImage && m.dataset.line !== undefined) {
      // 行號在放開時才讀：圖片沿用到別的位置時 data-line 會更新
      const commit = (w: number | null) => onResizeImage(Number(m.dataset.line), src, Number(m.dataset.nth ?? 0), w)
      cleanups.push(attachImageResizer(m, () => box.querySelector<HTMLElement>('img, canvas'), commit, { labels: opts.imageResizeLabels, size }))
    }
    mediaCleanups.set(m, () => cleanups.forEach((c) => c()))
  }

  const mountEmbed = (e: HTMLElement) => {
    const cleanups = [mountEmbedIn(e, opts.mountEmbed)]
    const { onResizeEmbed } = opts
    if (onResizeEmbed && e.dataset.line !== undefined) {
      // 行號在放開時才讀：區塊沿用到別的位置時 data-line 會更新
      const commit = (h: number | null) => onResizeEmbed(Number(e.dataset.line), e.dataset.embed ?? '', Number(e.dataset.nth ?? 0), h)
      cleanups.push(attachEmbedResizer(e, commit, opts.embedResizeLabels))
    }
    return () => cleanups.forEach((c) => c())
  }

  const releaseMedia = (m: HTMLElement) => {
    mediaCleanups.get(m)?.()
    mediaCleanups.delete(m)
  }

  const releaseBlock = (n: Node) => {
    blockCleanups.get(n)?.()
    blockCleanups.delete(n)
    keys.delete(n)
    if (n instanceof Element) {
      withSelf(n, '.sd-media').forEach(releaseMedia)
      for (const e of withSelf(n, '.sd-embed')) {
        embedCleanups.get(e)?.()
        embedCleanups.delete(e)
      }
    }
  }

  const update = (html: string) => {
    if (html === last) return
    if (last === null) el.replaceChildren()
    last = html
    const tpl = document.createElement('template')
    tpl.innerHTML = html

    // 舊的頂層區塊依內容分組，內容一樣的照順序沿用
    const pool = new Map<string, Node[]>()
    for (const n of el.childNodes) {
      const k = keys.get(n)
      if (k !== undefined) pool.set(k, [...(pool.get(k) ?? []), n])
    }
    const next: Node[] = []
    const added: Node[] = []
    for (const n of [...tpl.content.childNodes]) {
      const k = blockKey(n)
      const queue = pool.get(k)
      const old = queue?.[0]
      if (old && syncPositions(old, n)) {
        queue!.shift()
        next.push(old)
      } else {
        keys.set(n, k)
        next.push(n)
        added.push(n)
      }
    }
    const kept = new Set(next)
    const removed = [...el.childNodes].filter((n) => !kept.has(n))

    // 換掉的區塊裡已經載好的圖片：新區塊有一樣的就搬過去
    const spare = new Map<string, HTMLElement[]>()
    for (const n of removed) {
      if (!(n instanceof Element)) continue
      for (const m of withSelf(n, '.sd-media')) if (mediaCleanups.has(m)) spare.set(mediaKey(m), [...(spare.get(mediaKey(m)) ?? []), m])
    }
    for (const n of added) {
      if (!(n instanceof HTMLElement)) continue
      for (const m of withSelf(n, '.sd-media')) {
        const reuse = spare.get(mediaKey(m))?.shift()
        if (reuse) {
          copyPositions(m, reuse)
          m.replaceWith(reuse)
        } else mountMedia(m)
      }
      // 嵌入的頁面在 iframe 裡，搬動位置也會重新載入，所以不像圖片那樣沿用，直接重新掛
      for (const e of withSelf(n, '.sd-embed')) embedCleanups.set(e, mountEmbed(e))
      if (opts.onResizeRow) blockCleanups.set(n, addRowResizers(n, opts.onResizeRow))
    }
    removed.forEach(releaseBlock)

    // 照新的順序排好，多出來的拿掉
    let cur = el.firstChild
    for (const n of next) {
      if (n === cur) cur = cur.nextSibling
      else el.insertBefore(n, cur)
    }
    while (cur) {
      const after: ChildNode | null = cur.nextSibling
      cur.remove()
      cur = after
    }
  }

  // 預覽裡可能有另一個預覽（嵌入的筆記）：連結歸最近的那一個處理，外層不要再打開一次
  el.setAttribute('data-sd-preview-mount', '')
  const onClick = (e: MouseEvent) => {
    const a = (e.target as HTMLElement).closest('a')
    if (!a || a.closest('[data-sd-preview-mount]') !== el) return
    e.preventDefault()
    if (a.dataset.wikilink) opts.onOpenLink?.(a.dataset.wikilink, 'wikilink', a)
    else if (a.getAttribute('href')) opts.onOpenLink?.(a.getAttribute('href')!, 'url', a)
  }
  el.addEventListener('click', onClick)
  return {
    update,
    destroy: () => {
      el.removeEventListener('click', onClick)
      ;[...keys.keys()].forEach(releaseBlock)
    },
  }
}

/** 把渲染好的 HTML 放進元素，掛上媒體元件並處理連結點擊。回傳清除函式。 */
export function mountRendered(el: HTMLElement, html: string, opts: MountOptions): () => void {
  const m = createPreviewMount(el, opts)
  m.update(html)
  return m.destroy
}
