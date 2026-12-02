// 嵌入頁面：`![[HTML 頁面]]`（高度跟著內容）、`![[HTML 頁面|400]]`（固定高度，px）。
// 在表格裡 `|` 是分欄，要寫成 `![[HTML 頁面\|400]]`（預覽的表格會把 `\|` 還原成 `|`；這裡的解析也認得）。
// 這裡產生外框（標題列 + 放內容的盒子）和底部調整高度的把手；內容由呼叫端用 `mountEmbed` 掛上去（app-shell 在沙盒裡顯示那一頁）。
// 預覽（render.ts）和混合模式（live-preview.ts）用同一份外框，兩邊看起來、用起來都一樣。

export interface Embed {
  target: string
  /** 固定高度（px）；null 是跟著內容的高度（自動）。 */
  height: number | null
}

/**
 * 掛上嵌入的內容。`el` 是放內容的盒子：固定高度時它已經有高度，內容填滿它；
 * 自動高度時由內容自己設定它的高度（用 `autoEmbedHeight` 限制範圍）。回傳清除函式。
 */
export type MountEmbed = (el: HTMLElement, embed: Embed) => () => void

export const MIN_EMBED_HEIGHT = 80
const MAX_EMBED_HEIGHT = 4000
/** 自動高度的上限：內容更長就在框裡捲動（也擋住「頁面跟著框變高、框又跟著頁面變高」的循環）。 */
export const MAX_AUTO_EMBED_HEIGHT = 800
const MIN_AUTO_EMBED_HEIGHT = 40

/** 找 `![[…]]`（g 旗標，給 matchAll 用）。 */
export const EMBED_RE = /!\[\[([^[\]\n|]+)(?:\|([^[\]\n]+))?\]\]/g
/** 從字串開頭比對一個 `![[…]]`。 */
export const EMBED_AT = /^!\[\[([^[\]\n|]+)(?:\|([^[\]\n]+))?\]\]/

const clampHeight = (h: number) => Math.min(MAX_EMBED_HEIGHT, Math.max(MIN_EMBED_HEIGHT, Math.round(h)))

/** 內容回報的高度 → 自動高度的盒子要多高。 */
export const autoEmbedHeight = (h: number) => Math.min(MAX_AUTO_EMBED_HEIGHT, Math.max(MIN_AUTO_EMBED_HEIGHT, Math.ceil(h)))

/** 表格裡的 `目標\|參數`：目標後面跳脫用的 `\` 不算目標的一部分。 */
const unescapeTarget = (target: string, param: string | undefined) => (param !== undefined ? target.replace(/\\$/, '') : target)

/** `![[目標|參數]]` 的兩個捕捉群組 → 目標和高度（參數不是數字就是自動高度）。 */
export function parseEmbed(target: string, param: string | undefined): Embed {
  const height = param && /^\s*\d+\s*$/.test(param) ? clampHeight(Number(param)) : null
  return { target: unescapeTarget(target, param).trim(), height }
}

/** 標題列高度選單的預設高度（px）。 */
export const EMBED_HEIGHT_PRESETS = { small: 240, medium: 400, large: 640 } as const

/** 調整高度的介面文字（介面語言由呼叫端決定）。 */
export interface EmbedResizeLabels {
  /** 底部把手的提示。 */
  hint: string
  /** 高度選單的名稱。 */
  height: string
  /** 自動高度（跟著內容）。 */
  auto: string
  small: string
  medium: string
  large: string
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

/**
 * 外框的 HTML：都用 span（會出現在段落裡），樣式上是區塊。標題是 `[[連結]]`，點了打開那一頁。
 * `attrs` 是預覽加上的原文位置（data-line、data-nth）。
 */
export function embedHtml({ target, height }: Embed, attrs = ''): string {
  const fixed = height !== null
  return (
    `<span class="sd-embed" data-embed="${esc(target)}"${fixed ? ` data-height="${height}"` : ''} data-testid="embed"${attrs}>` +
    `<span class="sd-embed-head"><a class="sd-wikilink" href="#" data-wikilink="${esc(target)}">${esc(target)}</a></span>` +
    `<span class="sd-embed-content"${fixed ? ` style="height: ${height}px"` : ''}></span>` +
    `</span>`
  )
}

const embedOf = (el: HTMLElement): Embed | null =>
  el.dataset.embed === undefined ? null : { target: el.dataset.embed, height: el.dataset.height ? Number(el.dataset.height) : null }

/** 在外框（`.sd-embed`）裡掛上內容。沒有 mount（例如測試）就留著空盒子。 */
export function mountEmbedIn(el: HTMLElement, mount: MountEmbed | undefined): () => void {
  const box = el.querySelector<HTMLElement>(':scope > .sd-embed-content')
  const embed = embedOf(el)
  if (!mount || !box || !embed) return () => {}
  return mount(box, embed)
}

/**
 * 調整高度的介面：外框底部的把手（拖曳時即時改變高度並顯示數字，放開時呼叫 `commit(新高度)`；
 * 雙擊呼叫 `commit(null)` 回到自動高度），有 `labels` 時標題列右邊再加高度選單（顯示現在的高度，選了就 commit）。
 */
export function attachEmbedResizer(el: HTMLElement, commit: (height: number | null) => void, labels?: EmbedResizeLabels): () => void {
  const hint = labels?.hint
  const box = el.querySelector<HTMLElement>(':scope > .sd-embed-content')
  if (!box) return () => {}
  el.classList.add('sd-embed-resizable')
  const handle = document.createElement('span')
  handle.className = 'sd-embed-resize'
  handle.dataset.testid = 'embed-resize'
  handle.contentEditable = 'false'
  handle.setAttribute('role', 'separator')
  handle.setAttribute('aria-orientation', 'horizontal')
  if (hint) {
    handle.title = hint
    handle.setAttribute('aria-label', hint)
  }
  el.appendChild(handle)

  const down = (e: PointerEvent) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    const startY = e.clientY
    const startH = box.getBoundingClientRect().height
    const before = box.style.height
    let height = startH
    try {
      handle.setPointerCapture(e.pointerId)
    } catch {
      /* 程式送出的事件（測試）沒有真的指標 */
    }
    el.classList.add('sd-resizing')
    el.dataset.resizeHeight = String(Math.round(startH))
    const move = (ev: PointerEvent) => {
      height = clampHeight(startH + ev.clientY - startY)
      box.style.height = `${height}px`
      el.dataset.resizeHeight = String(height)
    }
    const up = () => {
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', up)
      handle.removeEventListener('pointercancel', up)
      el.classList.remove('sd-resizing')
      delete el.dataset.resizeHeight
      if (Math.round(height) !== Math.round(startH)) commit(height) // 寫回原文後會重畫；在那之前維持新的高度
      else box.style.height = before
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', up)
    handle.addEventListener('pointercancel', up)
  }
  const reset = (e: MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (el.dataset.height) commit(null)
  }
  // CodeMirror 和預覽的點擊處理不要收到把手上的事件
  const stop = (e: Event) => e.stopPropagation()
  handle.addEventListener('pointerdown', down)
  handle.addEventListener('dblclick', reset)
  handle.addEventListener('mousedown', stop)
  handle.addEventListener('click', stop)
  const menu = labels ? heightMenu(el, labels, commit) : null
  return () => {
    menu?.remove()
    handle.removeEventListener('pointerdown', down)
    handle.removeEventListener('dblclick', reset)
    handle.removeEventListener('mousedown', stop)
    handle.removeEventListener('click', stop)
    handle.remove()
    el.classList.remove('sd-embed-resizable')
  }
}

/**
 * 標題列右邊的高度選單：自動、小、中、大，現在的高度不是預設值時多一個「420px」。用原生的 select：
 * 選單不會被外框裁掉，鍵盤也能操作。
 */
function heightMenu(el: HTMLElement, labels: EmbedResizeLabels, commit: (height: number | null) => void): HTMLElement | null {
  const head = el.querySelector<HTMLElement>(':scope > .sd-embed-head')
  if (!head) return null
  const current = el.dataset.height ? Number(el.dataset.height) : null
  const select = document.createElement('select')
  select.className = 'sd-embed-size'
  select.dataset.testid = 'embed-size'
  select.title = labels.height
  select.setAttribute('aria-label', labels.height)
  const option = (value: string, text: string) => {
    const o = document.createElement('option')
    o.value = value
    o.textContent = text
    select.appendChild(o)
  }
  option('', labels.auto)
  for (const k of ['small', 'medium', 'large'] as const) option(String(EMBED_HEIGHT_PRESETS[k]), `${labels[k]} ${EMBED_HEIGHT_PRESETS[k]}px`)
  if (current !== null && !Object.values(EMBED_HEIGHT_PRESETS).includes(current as never)) option(String(current), `${current}px`)
  select.value = current === null ? '' : String(current)
  select.addEventListener('change', () => commit(select.value === '' ? null : Number(select.value)))
  // 混合模式點框會進入編輯、預覽會處理連結：選單上的點擊不要傳出去（不 preventDefault，不然選單打不開）
  for (const type of ['mousedown', 'pointerdown', 'click'] as const) select.addEventListener(type, (e) => e.stopPropagation())
  head.appendChild(select)
  return select
}

/**
 * 把從 `from` 開始的 `![[…]]` 改成新的高度（null = 拿掉，回到自動）。目標照原文保留；
 * 在表格裡（那一行以 `|` 開頭）寫成 `\|`，不然會被當成分欄。
 */
export function resizeEmbedEdit(text: string, from: number, height: number | null): { from: number; to: number; insert: string } | null {
  const m = EMBED_AT.exec(text.slice(from))
  if (!m) return null
  const inTable = /^\s*\|/.test(text.slice(text.lastIndexOf('\n', from - 1) + 1, from))
  const target = unescapeTarget(m[1]!, m[2])
  const insert = `![[${target}${height === null ? '' : `${inTable ? '\\|' : '|'}${clampHeight(height)}`}]]`
  return insert === m[0] ? null : { from, to: from + m[0].length, insert }
}

/**
 * 預覽模式：渲染出來的嵌入只知道它在第幾行開始的段落（`line`，從 0 起算）、目標、是這一行裡第幾個同目標的嵌入（`nth`）。
 * 從那一行開始找原文裡對應的 `![[…]]`。
 */
export function findEmbedInSource(text: string, line: number, target: string, nth: number): number | null {
  let start = 0
  for (let i = 0; i < line; i++) {
    const nl = text.indexOf('\n', start)
    if (nl < 0) return null
    start = nl + 1
  }
  let seen = 0
  for (const m of text.slice(start).matchAll(EMBED_RE)) {
    if (parseEmbed(m[1]!, m[2]).target !== target) continue
    if (seen === nth) return start + m.index!
    seen++
  }
  return null
}

/** 預覽模式拖曳放開時：找到原文裡那個嵌入，算出要改的範圍。 */
export function embedResizeEdit(
  text: string, line: number, target: string, nth: number, height: number | null,
): { from: number; to: number; insert: string } | null {
  const at = findEmbedInSource(text, line, target, nth)
  return at === null ? null : resizeEmbedEdit(text, at, height)
}
