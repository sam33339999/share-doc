// HTML 頁面交給模型之前的整理：
// - `compactHtml`：貼在頁面裡的函式庫（three.js、React…）、壓縮過的程式碼、base64 資源換成一行說明，留下使用者自己寫的部分。
//   AI 產生的單檔 HTML 常把整份函式庫貼進 <script>，沒有打包也沒有 tree-shaking；不拿掉的話它會把自己寫的那一小塊擠出上限。
// - `htmlCard`：從原始碼直接抽出來的「頁面卡」（標題、大綱、互動元件、函式庫、樣式、函式名稱），不用模型，
//   讓模型不必讀完整份原始碼就知道這一頁長什麼樣、有什麼功能。
//
// 只用字串處理，不用 DOM（測試和沒有 DOM 的環境也能跑；壞掉的 HTML 也不會丟例外）。
import { SITE_VENDOR_BYTES } from '@share-doc/model'

export interface Omitted {
  /** 省略了什麼（函式庫的名稱、「minified code」、「image/png data」…）。 */
  what: string
  /** 省略了幾個字元。 */
  chars: number
}

export interface CompactHtml {
  text: string
  omitted: Omitted[]
}

/** 壓縮過的程式碼：一行超過這麼長。 */
const MINIFIED_LINE_CHARS = 2000
/** 小於這個大小的區塊不判斷是不是函式庫（自己寫的小工具函式就算壓成一行也留著）。 */
const MIN_LIBRARY_CHARS = 20_000
/** 資料區塊（JSON、樣板）超過這個大小只留開頭。 */
const MAX_DATA_BLOCK_CHARS = 20_000
const DATA_BLOCK_HEAD_CHARS = 2000
/** 內嵌的 SVG 超過這個大小只留外層標籤。 */
const MAX_INLINE_SVG_CHARS = 8000
/** `data:` 網址超過這個長度才省略（小圖示留著沒關係）。 */
const MIN_DATA_URI_CHARS = 200

const kb = (chars: number) => (chars < 1024 ? `${chars} chars` : `${Math.round(chars / 1024)} KB`)

/** 常見函式庫的名稱（開頭的版權註解沒有寫名字時，從內容猜）。 */
const KNOWN_LIBRARIES: [RegExp, string][] = [
  [/\bTHREE\b|three\.js|REVISION\s*=\s*['"]\d+/, 'three.js'],
  [/react-dom|ReactDOM/, 'react-dom'],
  [/\breact\.(production|development)|__SECRET_INTERNALS_DO_NOT_USE|\bReact\b.*createElement/, 'react'],
  [/@babel\/standalone|\bBabel\b.*transform/, 'babel'],
  [/\bjQuery\b/, 'jquery'],
  [/\bd3\b.*(selection|scaleLinear)|d3js\.org/, 'd3'],
  [/Chart\.js|chartjs/, 'chart.js'],
  [/\bVue\b.*(createApp|reactive)|vuejs\.org/, 'vue'],
  [/tailwindcss/, 'tailwindcss'],
  [/\bBootstrap\b/, 'bootstrap'],
  [/\bgsap\b|GreenSock/, 'gsap'],
  [/\becharts\b/, 'echarts'],
  [/\bmermaid\b/, 'mermaid'],
  [/\bkatex\b/i, 'katex'],
  [/\bhljs\b|highlight\.js/, 'highlight.js'],
  [/\blodash\b/, 'lodash'],
  [/\bp5\b.*prototype|p5js\.org/, 'p5.js'],
  [/\bPIXI\b/, 'pixi.js'],
  [/\bLeaflet\b/, 'leaflet'],
  [/\bAlpine\b/, 'alpine.js'],
]

/** 開頭的版權註解的第一行（`jQuery v3.7.1 | (c) OpenJS…` → `jQuery v3.7.1`）。沒有版權字樣的註解不算。 */
function bannerName(code: string): string | null {
  const head = code.slice(0, 2000)
  const m = /^\s*\/\*[!*]?([\s\S]*?)\*\//.exec(head) ?? /^\s*\/\/[!/]?\s*(.+)/.exec(head)
  if (!m) return null
  const text = m[1]!
  const licensed = /@license|@preserve|copyright|\(c\)|licen[sc]ed|MIT|Apache|BSD/i.test(text) || /^\s*\/\*!/.test(head)
  if (!licensed) return null
  const line = text
    .split('\n')
    .map((l) => l.replace(/^[\s*]+/, '').replace(/@license\s*/i, '').trim())
    .find((l) => l && !/^(copyright|\(c\)|licen[sc]ed|released under|this source code)/i.test(l))
  if (!line) return null
  return line.split(/\s[|–—]\s|\s-\s/)[0]!.slice(0, 60).trim() || null
}

function sniffName(code: string): string | null {
  const sample = code.slice(0, 20_000)
  return KNOWN_LIBRARIES.find(([re]) => re.test(sample))?.[1] ?? null
}

/** 這一行是壓縮過的程式碼。 */
const isMinifiedLine = (line: string) => line.length > MINIFIED_LINE_CHARS

interface Verdict {
  /** 省略後放在區塊裡的內容。 */
  body: string
  omitted: Omitted[]
}

/**
 * 一個 script／style 區塊的內容：是函式庫或壓縮過的程式碼就換成說明。回傳 null 是整塊留著。
 * `comment` 把說明包成那種語言的註解。
 */
function judgeCode(code: string, lang: 'js' | 'css', own = false): Verdict | null {
  if (code.length < MIN_LIBRARY_CHARS) return null
  const lines = code.split('\n')
  const long = lines.filter(isMinifiedLine)
  const longChars = long.reduce((n, l) => n + l.length, 0)
  const banner = bannerName(code)
  const note = (what: string, chars: number) => `/* [${lang === 'js' ? 'library' : 'stylesheet'} omitted: ${what}, ${kb(chars)}] */`

  // 壓縮過的函式庫後面接著自己寫的程式碼（AI 產生的單檔頁面最常見的寫法）：只拿掉那幾行很長的，其他留著
  if (long.length && longChars >= code.length * 0.5) {
    const restChars = code.length - longChars
    const name = banner ?? sniffName(code) ?? 'minified code'
    if (restChars <= MIN_LIBRARY_CHARS * 2 && lines.some((l) => !isMinifiedLine(l) && /[A-Za-z]/.test(l) && !/^\s*(\/\/|\/\*|\*)/.test(l))) {
      const omitted: Omitted[] = []
      const kept = lines.map((l) => {
        if (!isMinifiedLine(l)) return l
        const what = bannerName(l) ?? sniffName(l) ?? 'minified code'
        omitted.push({ what, chars: l.length })
        return note(what, l.length)
      })
      return { body: kept.join('\n'), omitted }
    }
    return { body: note(name, code.length), omitted: [{ what: name, chars: code.length }] }
  }
  // JSX、TypeScript（要在瀏覽器裡轉譯的）一定是自己寫的：只拿掉壓縮過的那幾行
  if (own) return null
  // 沒壓縮但整份貼進來的函式庫：有版權註解，或大到不像自己寫的
  if (banner) return { body: note(banner, code.length), omitted: [{ what: banner, chars: code.length }] }
  if (code.length > SITE_VENDOR_BYTES) {
    const name = sniffName(code) ?? (lang === 'js' ? 'large script, probably a library or a bundle' : 'large stylesheet')
    return { body: note(name, code.length), omitted: [{ what: name, chars: code.length }] }
  }
  return null
}

const attr = (attrs: string, name: string): string | null => {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attrs)
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : null
}

/** 要在瀏覽器裡轉譯的程式碼（JSX、TypeScript）：函式庫不會這樣放，一定是自己寫的。 */
const isOwnType = (type: string | null) => !!type && /babel|jsx|typescript/i.test(type)

/** script 的 type 是不是程式碼（不是 JSON、樣板、importmap 這種資料）。 */
function isCodeType(type: string | null): boolean {
  if (!type) return true
  const t = type.trim().toLowerCase()
  return t === 'module' || /(java|ecma)script|babel|jsx|typescript/.test(t)
}

/** `data:` 網址（圖片、字型、模型檔）換成說明。 */
function stripDataUris(text: string, omitted: Omitted[]): string {
  return text.replace(/data:([a-z0-9.+-]+\/[a-z0-9.+-]+)?((?:;[a-z0-9=._-]+)*),([A-Za-z0-9+/=%_.~-]+)/gi, (all, mime: string | undefined, _params: string, payload: string) => {
    if (payload.length < MIN_DATA_URI_CHARS) return all
    const what = `${mime ?? 'binary'} data`
    omitted.push({ what, chars: all.length })
    return `data:${mime ?? ''};[${kb(all.length)} omitted]`
  })
}

/** 沒有 `data:` 開頭的一長串 base64（`atob("…")`、內嵌的 wasm、字型）。 */
function stripBase64(text: string, omitted: Omitted[]): string {
  return text.replace(/[A-Za-z0-9+/]{2000,}={0,2}/g, (all) => {
    omitted.push({ what: 'base64 data', chars: all.length })
    return `[${kb(all.length)} of base64 data omitted]`
  })
}

/** 很大的內嵌 SVG：留外層標籤（看得出大小和 class），裡面的路徑省略。 */
function stripLargeSvg(text: string, omitted: Omitted[]): string {
  return text.replace(/(<svg\b[^>]*>)([\s\S]*?)(<\/svg\s*>)/gi, (all, open: string, inner: string, close: string) => {
    if (all.length <= MAX_INLINE_SVG_CHARS) return all
    omitted.push({ what: 'inline SVG', chars: inner.length })
    return `${open}<!-- [${kb(inner.length)} of SVG markup omitted] -->${close}`
  })
}

interface Block {
  tag: 'script' | 'style'
  attrs: string
  /** 內容在原文裡的範圍。 */
  from: number
  to: number
}

/** 找出所有 `<script>`、`<style>` 區塊（跟瀏覽器一樣，遇到第一個結束標籤就結束；沒有結束標籤的不算）。 */
function scanBlocks(text: string): Block[] {
  const out: Block[] = []
  const lower = text.toLowerCase()
  const open = /<(script|style)\b([^>]*)>/gi
  for (let m = open.exec(text); m; m = open.exec(text)) {
    const tag = m[1]!.toLowerCase() as Block['tag']
    const from = m.index + m[0].length
    // 沒有結束標籤：瀏覽器會把後面全部當成它的內容
    const end = lower.indexOf(`</${tag}`, from)
    const to = end === -1 ? text.length : end
    out.push({ tag, attrs: m[2]!, from, to })
    if (end === -1) break
    open.lastIndex = to
  }
  return out
}

export type HtmlPart = 'markup' | 'styles' | 'scripts'

/** 原始碼的其中一部分：`styles` 是所有 `<style>` 的內容、`scripts` 是所有 `<script>`（含標籤，看得出 type 和 src）、`markup` 是其餘的標記。 */
export function htmlPart(text: string, part: HtmlPart): string {
  const out: string[] = []
  let at = 0
  for (const b of scanBlocks(text)) {
    const openFrom = text.lastIndexOf('<', b.from - 1)
    const close = text.indexOf('>', b.to)
    const end = close === -1 ? text.length : close + 1
    if (part === 'markup') out.push(text.slice(at, openFrom))
    else if (part === 'styles' && b.tag === 'style') out.push(text.slice(b.from, b.to).trim())
    else if (part === 'scripts' && b.tag === 'script') out.push(text.slice(openFrom, end))
    at = end
  }
  if (part === 'markup') out.push(text.slice(at))
  return out.filter((s) => s.trim()).join(part === 'markup' ? '' : '\n\n')
}

/** 把 HTML 原始碼裡的函式庫、壓縮過的程式碼、內嵌的二進位資料換成一行說明。 */
export function compactHtml(source: string): CompactHtml {
  const omitted: Omitted[] = []
  // 先拿掉 data: 網址：一張貼圖就能讓一小段自己寫的程式碼大到被當成函式庫
  const text = stripLargeSvg(stripBase64(stripDataUris(source, omitted), omitted), omitted)
  const parts: string[] = []
  let at = 0
  for (const b of scanBlocks(text)) {
    const code = text.slice(b.from, b.to)
    let body: string | null = null
    if (b.tag === 'script' && !isCodeType(attr(b.attrs, 'type'))) {
      // 資料區塊（JSON、樣板）：留開頭看得出結構就好。importmap 很短而且說明用了哪些函式庫，整個留著
      if (code.length > MAX_DATA_BLOCK_CHARS && attr(b.attrs, 'type')?.toLowerCase() !== 'importmap') {
        const cut = code.length - DATA_BLOCK_HEAD_CHARS
        omitted.push({ what: `${attr(b.attrs, 'type')} data`, chars: cut })
        body = `${code.slice(0, DATA_BLOCK_HEAD_CHARS)}\n… [${kb(cut)} more data omitted]\n`
      }
    } else {
      const verdict = judgeCode(code, b.tag === 'script' ? 'js' : 'css', b.tag === 'script' && isOwnType(attr(b.attrs, 'type')))
      if (verdict) {
        omitted.push(...verdict.omitted)
        body = verdict.body
      }
    }
    if (body === null) continue
    parts.push(text.slice(at, b.from), body)
    at = b.to
  }
  parts.push(text.slice(at))
  return { text: parts.join(''), omitted }
}

/** 省略了什麼的一行說明（同名的合併）；沒有省略是 ''。 */
export function omittedSummary(omitted: readonly Omitted[]): string {
  if (!omitted.length) return ''
  const by = new Map<string, number>()
  for (const o of omitted) by.set(o.what, (by.get(o.what) ?? 0) + o.chars)
  return [...by].map(([what, chars]) => `${what} (${kb(chars)})`).join(', ')
}

// ── 頁面卡 ──

const decode = (s: string) =>
  s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")

/** 標籤裡的文字（拿掉裡面的標籤、JSX 的 `{…}`，壓成一行）。 */
const innerText = (html: string) => decode(html.replace(/<[^>]*>/g, ' ').replace(/\{[^{}]*\}/g, ' ')).replace(/\s+/g, ' ').trim()

const short = (s: string, max = 40) => (s.length > max ? `${s.slice(0, max - 1)}…` : s)

function unique<T>(items: Iterable<T>, max: number): { list: T[]; more: number } {
  const all = [...new Set(items)]
  return { list: all.slice(0, max), more: Math.max(0, all.length - max) }
}

const joinMore = ({ list, more }: { list: string[]; more: number }, sep = ', ') => list.join(sep) + (more ? `${sep}… (+${more})` : '')

function* matches(text: string, re: RegExp): Generator<RegExpExecArray> {
  for (let m = re.exec(text); m; m = re.exec(text)) yield m
}

/** 標籤的屬性（正規表示式的片段）：引號和 JSX 的 `{…}` 裡可以有 `>`（`onClick={() => go()}`）。 */
const ATTRS = String.raw`((?:"[^"]*"|'[^']*'|\{(?:[^{}]|\{[^{}]*\})*\}|[^>"'{])*)`
const tagRe = (open: string, rest: string) => new RegExp(`<${open}\\b${ATTRS}>${rest}`, 'gi')

/** 互動元件：按鈕、導覽連結、表單欄位。靜態標籤和 JSX 都算（JSX 的屬性名稱一樣）。 */
function controls(markup: string): string[] {
  const out: string[] = []
  for (const m of matches(markup, tagRe('button', String.raw`([\s\S]*?)<\/button\s*>`))) {
    const label = innerText(m[2]!) || attr(m[1]!, 'aria-label') || attr(m[1]!, 'title') || attr(m[1]!, 'id')
    if (label) out.push(`button "${short(label)}"`)
  }
  for (const nav of matches(markup, /<nav\b[^>]*>([\s\S]*?)<\/nav\s*>/gi)) {
    for (const a of matches(nav[1]!, /<a\b[^>]*>([\s\S]*?)<\/a\s*>/gi)) {
      const label = innerText(a[1]!)
      if (label) out.push(`nav link "${short(label)}"`)
    }
  }
  for (const m of matches(markup, /<(?:[a-z]+)\b([^>]*\brole\s*=\s*["']?(?:tab|menuitem|switch)\b[^>]*)>([\s\S]*?)<\//gi)) {
    const label = innerText(m[2]!) || attr(m[1]!, 'aria-label')
    if (label) out.push(`${attr(m[1]!, 'role')} "${short(label)}"`)
  }
  for (const m of matches(markup, tagRe('select', String.raw`([\s\S]*?)<\/select\s*>`))) {
    const options = [...matches(m[2]!, /<option\b[^>]*>([\s\S]*?)(?=<\/option|<option|$)/gi)].map((o) => innerText(o[1]!)).filter(Boolean)
    const name = attr(m[1]!, 'aria-label') || attr(m[1]!, 'id') || attr(m[1]!, 'name') || ''
    out.push(`select${name ? ` ${short(name)}` : ''}${options.length ? ` (${joinMore(unique(options.map((o) => short(o, 20)), 6), ' / ')})` : ''}`)
  }
  for (const m of matches(markup, tagRe('(input|textarea)', ''))) {
    const type = m[1]!.toLowerCase() === 'textarea' ? 'textarea' : (attr(m[2]!, 'type') ?? 'text').toLowerCase()
    if (type === 'hidden') continue
    const name = attr(m[2]!, 'aria-label') || attr(m[2]!, 'placeholder') || attr(m[2]!, 'id') || attr(m[2]!, 'name') || ''
    out.push(`${type === 'textarea' ? 'textarea' : `input[${type}]`}${name ? ` "${short(name)}"` : ''}`)
  }
  return out
}

const COLOR_RE = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b|\b(?:rgb|hsl|oklch)a?\([^)]{3,40}\)/gi

/** 樣式的重點：字體、最常用的顏色、CSS 變數、有沒有深色模式和響應式。 */
function styleFacts(css: string): string[] {
  const out: string[] = []
  const fonts = unique([...matches(css, /font-family\s*:\s*([^;}{]+)/gi)].map((m) => short(m[1]!.replace(/\s+/g, ' ').trim(), 60)), 3)
  if (fonts.list.length) out.push(`fonts: ${joinMore(fonts, ' | ')}`)
  const count = new Map<string, number>()
  for (const m of css.match(COLOR_RE) ?? []) {
    const c = m.toLowerCase().replace(/\s+/g, '')
    count.set(c, (count.get(c) ?? 0) + 1)
  }
  const colors = [...count].sort((a, b) => b[1] - a[1]).slice(0, 8)
  if (colors.length) out.push(`most used colors: ${colors.map(([c, n]) => `${c} ×${n}`).join(', ')}`)
  const vars = unique([...matches(css, /(--[\w-]+)\s*:\s*([^;}{]+)/g)].map((m) => `${m[1]}: ${short(m[2]!.trim(), 30)}`), 16)
  if (vars.list.length) out.push(`CSS variables: ${joinMore(vars, '; ')}`)
  const widths = unique([...matches(css, /@media[^{]*\((?:max|min)-width\s*:\s*([\d.]+(?:px|em|rem))\)/gi)].map((m) => m[1]!), 5)
  const traits = [
    /prefers-color-scheme\s*:\s*dark|\.dark\b|\[data-theme/.test(css) ? 'dark mode' : '',
    widths.list.length ? `responsive breakpoints at ${widths.list.join(', ')}` : '',
    /display\s*:\s*grid/.test(css) ? 'CSS grid' : '',
    /@keyframes|animation\s*:|transition\s*:/.test(css) ? 'animations/transitions' : '',
  ].filter(Boolean)
  if (traits.length) out.push(traits.join(', '))
  return out
}

/** 程式碼用到的瀏覽器功能（看得出這一頁會不會連網、存資料、畫圖）。 */
const USES: [RegExp, string][] = [
  [/\bfetch\s*\(|XMLHttpRequest/, 'network requests (fetch)'],
  [/\bWebSocket\s*\(|EventSource\s*\(/, 'WebSocket/SSE'],
  [/\blocalStorage\b|\bsessionStorage\b/, 'localStorage'],
  [/\bindexedDB\b/, 'IndexedDB'],
  [/getContext\s*\(\s*['"]2d/, 'canvas 2D'],
  [/getContext\s*\(\s*['"]webgl|WebGLRenderer/, 'WebGL'],
  [/requestAnimationFrame/, 'animation loop'],
  [/AudioContext|new Audio\(/, 'audio'],
  [/getUserMedia|geolocation/, 'camera/microphone/location'],
  [/\bdraggable\b|dragstart|pointerdown|touchstart/, 'drag / pointer gestures'],
  [/navigator\.clipboard/, 'clipboard'],
  [/postMessage\s*\(/, 'postMessage'],
  [/\buseState\b|\buseEffect\b/, 'React hooks'],
]

function scriptFacts(code: string, markup: string): string[] {
  const out: string[] = []
  const names = [
    ...[...matches(code, /\b(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]!),
    ...[...matches(code, /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^()]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/g)].map((m) => m[1]!),
    ...[...matches(code, /\bclass\s+([A-Za-z_$][\w$]*)/g)].map((m) => `class ${m[1]}`),
  ]
  const fns = unique(names, 40)
  if (fns.list.length) out.push(`functions: ${joinMore(fns)}`)
  const events = unique(
    [
      ...[...matches(code, /addEventListener\s*\(\s*['"]([\w-]+)['"]/g)].map((m) => m[1]!),
      ...[...matches(markup + code, /\son(click|change|input|submit|keydown|keyup|wheel|scroll|drop|pointerdown|pointermove|mouseenter|touchstart)\s*=/gi)].map((m) => m[1]!.toLowerCase()),
    ],
    12,
  )
  if (events.list.length) out.push(`handles events: ${joinMore(events)}`)
  const keys = unique([...matches(code, /(?:\.key|\.code)\s*===?\s*['"]([\w ]+)['"]|case\s+['"](Arrow\w+|Escape|Enter|Space|Tab)['"]/g)].map((m) => m[1] ?? m[2]!), 10)
  if (keys.list.length) out.push(`keyboard: ${joinMore(keys)}`)
  const uses = USES.filter(([re]) => re.test(code)).map(([, name]) => name)
  if (uses.length) out.push(`uses: ${uses.join(', ')}`)
  return out
}

/** 外部載入的函式庫和樣式（`<script src>`、`<link rel="stylesheet">`、importmap）。 */
function externals(text: string, blocks: Block[]): string[] {
  const out: string[] = []
  for (const b of blocks) {
    const src = b.tag === 'script' ? attr(b.attrs, 'src') : null
    if (src) out.push(src)
    if (b.tag === 'script' && attr(b.attrs, 'type')?.toLowerCase() === 'importmap') {
      for (const m of matches(text.slice(b.from, b.to), /"([^"]+)"\s*:\s*"([^"]+)"/g)) if (m[1] !== 'imports') out.push(`${m[1]} → ${m[2]}`)
    }
  }
  for (const m of matches(text, /<link\b([^>]*)>/gi)) {
    const href = attr(m[1]!, 'href')
    if (href && /stylesheet/i.test(attr(m[1]!, 'rel') ?? '')) out.push(href)
  }
  for (const m of matches(text, /\bimport\b[^'"()]*?from\s*['"]((?:https?:)?\/\/[^'"]+|[a-z@][\w@/.-]*)['"]/g)) out.push(m[1]!)
  return out.map((s) => short(s, 100))
}

/** 頁面卡最多幾個字元（五個嵌入頁面全附也只佔上限的一小部分）。 */
export const MAX_CARD_CHARS = 2500

/**
 * 頁面卡：這一頁長什麼樣、有什麼功能的摘要，每行一項。`compact` 是 `compactHtml` 的結果（函式庫已經拿掉）。
 * 抽不出東西（空白頁）回傳 ''。
 */
export function htmlCard(compact: CompactHtml, sourceChars = compact.text.length): string {
  const text = compact.text
  const blocks = scanBlocks(text)
  const code: string[] = []
  const css: string[] = []
  const markupParts: string[] = []
  let at = 0
  for (const b of blocks) {
    markupParts.push(text.slice(at, b.from))
    at = b.to
    const body = text.slice(b.from, b.to)
    if (b.tag === 'style') css.push(body)
    else if (isCodeType(attr(b.attrs, 'type'))) code.push(body)
  }
  markupParts.push(text.slice(at))
  // 註解裡的文字不放進頁面卡（頁面卡是我們產生的，模型會比較相信；註解是藏指令最容易的地方）
  const markup = markupParts.join('').replace(/<!--[\s\S]*?-->/g, '')
  const js = code.join('\n')
  // JSX 寫在 script 裡：標題、按鈕也從那裡找
  const visible = `${markup}\n${js}`
  // 行內樣式也算進配色
  const styles = `${css.join('\n')}\n${[...matches(markup, /\bstyle\s*=\s*"([^"]*)"/gi)].map((m) => m[1]).join(';')}`

  const lines: string[] = []
  const title = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(markup)
  if (title && innerText(title[1]!)) lines.push(`Title: ${short(innerText(title[1]!), 100)}`)
  const headings = unique(
    [...matches(visible, /<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi)].map((m) => `${'#'.repeat(Number(m[1]))} ${short(innerText(m[2]!), 60)}`).filter((h) => /\S\s\S/.test(h)),
    20,
  )
  if (headings.list.length) lines.push(`Headings: ${joinMore(headings, ' · ')}`)
  const sections = unique([...matches(markup, /<(header|nav|main|aside|footer|section|article|canvas|form|table|dialog|video|audio|iframe)\b([^>]*)>/gi)].map((m) => {
    const id = attr(m[2]!, 'id')
    const cls = attr(m[2]!, 'class')?.split(/\s+/)[0]
    return `${m[1]!.toLowerCase()}${id ? `#${id}` : cls ? `.${cls}` : ''}`
  }), 24)
  if (sections.list.length) lines.push(`Structure: ${joinMore(sections)}`)
  const ctl = unique(controls(visible), 30)
  if (ctl.list.length) lines.push(`Interactive elements: ${joinMore(ctl)}`)
  const libs = unique([...compact.omitted.filter((o) => !/ data$|^inline SVG$/.test(o.what)).map((o) => `${o.what} (inline, omitted)`), ...externals(text, blocks)], 16)
  if (libs.list.length) lines.push(`Libraries: ${joinMore(libs)}`)
  const style = styleFacts(styles)
  if (style.length) lines.push(`Style: ${style.join('; ')}`)
  const script = scriptFacts(js, markup)
  if (script.length) lines.push(`Script: ${script.join('; ')}`)
  if (!lines.length) return ''
  const cut = sourceChars - text.length
  lines.push(`Size: ${kb(text.length)} of source${cut > 0 ? ` after omitting ${kb(cut)} of library code and embedded data` : ''}`)
  const card = lines.join('\n')
  return card.length > MAX_CARD_CHARS ? `${card.slice(0, MAX_CARD_CHARS)}…` : card
}
