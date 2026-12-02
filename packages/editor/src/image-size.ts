// 圖片和 GIF 的大小：寫在說明文字後面，跟 Obsidian 一樣 —— `![說明|300](網址)`（寬 300px）、`![說明|300x200](網址)`（寬 × 高）。
// 沒寫就是原本的大小（太寬時縮到跟版面一樣寬）。滑鼠移到圖片上：旁邊出現直條把手（拖曳調整寬度；靠左的圖片在右邊、
// 置中的兩邊都有、靠右的在左邊），
// 左上角出現大小選單（小、中、大、原尺寸）。調整時只寫寬度，高度照比例；原尺寸是拿掉大小。
// 注意：在表格裡 `|` 會被當成分欄，要寫成 `\|`。

export interface ImageSize {
  width: number
  height: number | null
}

export const MIN_IMAGE_WIDTH = 32
const MAX_IMAGE_SIZE = 10000

const SIZE = /^([\s\S]*?)\s*\\?\|\s*(\d{1,5})(?:\s*[xX×]\s*(\d{1,5}))?\s*$/

/** `說明|300` → 說明 + 大小；沒有大小時 `size` 是 null。 */
export function parseImageAlt(raw: string): { alt: string; size: ImageSize | null } {
  const m = SIZE.exec(raw)
  if (!m) return { alt: raw, size: null }
  const width = Number(m[2])
  const height = m[3] ? Number(m[3]) : null
  if (width < 1 || width > MAX_IMAGE_SIZE || (height !== null && (height < 1 || height > MAX_IMAGE_SIZE))) return { alt: raw, size: null }
  return { alt: m[1]!, size: { width, height } }
}

/** 說明 + 大小 → `說明|300`。`escapePipe`：在表格裡要寫成 `\|`。 */
export function formatImageAlt(alt: string, size: ImageSize | null, escapePipe = false): string {
  if (!size) return alt
  const bar = escapePipe ? '\\|' : '|'
  return `${alt}${bar}${Math.round(size.width)}${size.height ? `x${Math.round(size.height)}` : ''}`
}

/** 套到 DOM 上：寬度固定、最多跟版面一樣寬；只給寬度時高度照比例。 */
export function applyImageSize(el: HTMLElement, size: ImageSize | null) {
  el.style.width = size ? `${size.width}px` : ''
  el.style.height = size?.height ? `${size.height}px` : ''
  if (size?.height) el.style.objectFit = 'contain'
}

/** Markdown 的圖片：`![說明](網址 "標題")`。 */
const IMAGE = /!\[((?:\\.|[^\]\\])*)\]\(\s*(<[^>]*>|[^\s)]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g

/** 文字裡從 `from` 開始的那張圖片，說明文字的範圍。 */
export function imageAltAt(text: string, from: number): { from: number; to: number; raw: string } | null {
  IMAGE.lastIndex = from
  const m = IMAGE.exec(text)
  if (!m || m.index !== from) return null
  return { from: from + 2, to: from + 2 + m[1]!.length, raw: m[1]! }
}

/** 把說明文字裡的大小換成新的寬度（null = 拿掉大小，原尺寸）：回傳要改的範圍（給 CodeMirror 或 Y.Text 用）。 */
export function resizeImageEdit(text: string, from: number, width: number | null): { from: number; to: number; insert: string } | null {
  const alt = imageAltAt(text, from)
  if (!alt) return null
  const inTable = /^\s*\|/.test(text.slice(text.lastIndexOf('\n', from - 1) + 1, from))
  const { alt: plain } = parseImageAlt(alt.raw.replace(/\\\|/g, '|'))
  const size = width === null ? null : { width: clampWidth(width), height: null }
  const insert = formatImageAlt(inTable ? plain.replace(/\|/g, '\\|') : plain, size, inTable)
  return insert === alt.raw ? null : { from: alt.from, to: alt.to, insert }
}

/**
 * 預覽模式：渲染出來的圖片只知道它在第幾行開始的段落（`line`，從 0 起算）、網址、是這一行裡第幾張同網址的圖片（`nth`）。
 * 從那一行開始找原文裡對應的圖片。`normalize` 把原文的網址轉成跟渲染結果一樣的寫法。
 */
export function findImageInSource(text: string, line: number, src: string, nth: number, normalize: (url: string) => string): number | null {
  let start = 0
  for (let i = 0; i < line; i++) {
    const nl = text.indexOf('\n', start)
    if (nl < 0) return null
    start = nl + 1
  }
  IMAGE.lastIndex = start
  let seen = 0
  for (let m = IMAGE.exec(text); m; m = IMAGE.exec(text)) {
    const url = m[2]!.replace(/^<|>$/g, '')
    if (normalize(url) === src) {
      if (seen === nth) return m.index
      seen++
    }
  }
  return null
}

/** 預覽模式拖曳放開時：找到原文裡那張圖片，算出要改的範圍。 */
export function imageResizeEdit(
  text: string, line: number, src: string, nth: number, width: number | null, normalize: (url: string) => string,
): { from: number; to: number; insert: string } | null {
  const at = findImageInSource(text, line, src, nth, normalize)
  return at === null ? null : resizeImageEdit(text, at, width)
}

export function clampWidth(w: number) {
  return Math.max(MIN_IMAGE_WIDTH, Math.min(MAX_IMAGE_SIZE, Math.round(w)))
}

/** 調整大小的介面文字（介面語言由呼叫端決定）。 */
export interface ImageResizeLabels {
  /** 把手的提示。 */
  hint: string
  small: string
  medium: string
  large: string
  /** 拿掉大小，回到圖片本來的大小。 */
  original: string
}

/** 大小選單的寬度（px）。比版面寬時一樣縮到跟版面一樣寬。 */
export const IMAGE_SIZE_PRESETS = { small: 240, medium: 480, large: 720 } as const
type Preset = keyof typeof IMAGE_SIZE_PRESETS | 'original'

/**
 * 在圖片（或 GIF 播放器）外框加上調整大小的介面：旁邊的直條把手（依對齊方式在右邊、左邊或兩邊；拖曳時即時改變寬度，放開時呼叫 `commit(新寬度)`），
 * 有 `labels` 時左上角再加大小選單（`commit(預設寬度)`，原尺寸是 `commit(null)`）。`size` 是目前的大小，標出選單裡哪一個是現在的。
 * `media()` 回傳真正顯示內容的元素（img、canvas），量它的寬度、拖曳時改它的寬度。
 */
export function attachImageResizer(
  wrap: HTMLElement,
  media: () => HTMLElement | null,
  commit: (width: number | null) => void,
  opts: { labels?: ImageResizeLabels; size?: ImageSize | null } = {},
): () => void {
  wrap.classList.add('sd-image-resizable')
  // 對齊方式決定把手在哪邊：靠左只有右邊、靠右只有左邊、置中兩邊都有（拖曳的那一邊要跟著滑鼠）。
  // 滑鼠移進來時才判斷：圖片可能被沿用到另一個對齊方式的區塊裡（見 render.ts 的 createPreviewMount）
  const refresh = () => (wrap.dataset.resizeAlign = alignOf(wrap))
  refresh()
  wrap.addEventListener('pointerenter', refresh)
  const handles = (['right', 'left'] as const).map((side) => {
    const handle = document.createElement('span')
    handle.className = `sd-resize-handle sd-resize-${side}`
    handle.dataset.testid = side === 'right' ? 'image-resize' : 'image-resize-left'
    handle.contentEditable = 'false'
    if (opts.labels) {
      handle.title = opts.labels.hint
      handle.setAttribute('aria-label', opts.labels.hint)
    }
    wrap.appendChild(handle)
    return { side, handle }
  })
  const menu = opts.labels ? sizeMenu(opts.labels, opts.size ?? null, (w) => {
    const el = media()
    if (el) applyImageSize(el, w === null ? null : { width: w, height: null }) // 寫回原文後會重畫；在那之前先變成新的大小
    commit(w)
  }) : null
  if (menu) wrap.appendChild(menu)
  const cleanups = handles.map(({ side, handle }) => {
    const down = (e: PointerEvent) => {
      const el = media()
      if (!el || e.button !== 0) return
      e.preventDefault()
      e.stopPropagation()
      // 往外拉變寬：右邊的把手往右、左邊的往左；置中時兩邊一起變，寬度要變兩倍才跟得上滑鼠
      const dir = (side === 'right' ? 1 : -1) * (refresh() === 'center' ? 2 : 1)
      const startX = e.clientX
      const startW = el.getBoundingClientRect().width
      const max = (wrap.parentElement?.getBoundingClientRect().width ?? Infinity) || Infinity
      let width = startW
      const before = { width: el.style.width, height: el.style.height }
      try {
        handle.setPointerCapture(e.pointerId)
      } catch {
        /* 程式送出的事件（測試）沒有真的指標 */
      }
      wrap.classList.add('sd-resizing')
      const move = (ev: PointerEvent) => {
        width = Math.min(max, Math.max(MIN_IMAGE_WIDTH, startW + (ev.clientX - startX) * dir))
        el.style.width = `${Math.round(width)}px`
        el.style.height = ''
        // GIF 播放器的外框跟著這個變數變寬、變窄
        wrap.style.setProperty('--sd-drag-width', `${Math.round(width)}px`)
        wrap.dataset.resizeWidth = String(Math.round(width))
      }
      const up = () => {
        handle.removeEventListener('pointermove', move)
        handle.removeEventListener('pointerup', up)
        handle.removeEventListener('pointercancel', up)
        wrap.classList.remove('sd-resizing')
        delete wrap.dataset.resizeWidth
        wrap.style.removeProperty('--sd-drag-width')
        if (Math.round(width) !== Math.round(startW)) {
          el.style.width = `${clampWidth(width)}px` // 寫回原文後會重畫；在那之前維持新的大小
          commit(clampWidth(width))
        } else {
          el.style.width = before.width
          el.style.height = before.height
        }
      }
      handle.addEventListener('pointermove', move)
      handle.addEventListener('pointerup', up)
      handle.addEventListener('pointercancel', up)
    }
    // CodeMirror 和預覽的點擊處理不要收到把手上的事件
    const stop = (e: Event) => e.stopPropagation()
    handle.addEventListener('pointerdown', down)
    handle.addEventListener('mousedown', stop)
    handle.addEventListener('click', stop)
    return () => {
      handle.removeEventListener('pointerdown', down)
      handle.removeEventListener('mousedown', stop)
      handle.removeEventListener('click', stop)
      handle.remove()
    }
  })
  return () => {
    cleanups.forEach((c) => c())
    wrap.removeEventListener('pointerenter', refresh)
    menu?.remove()
  }
}

/** 圖片所在的版面容器怎麼對齊（`:::center`、`:::right`）；不在容器裡是靠左。 */
function alignOf(el: HTMLElement): 'left' | 'center' | 'right' {
  const a = el.closest<HTMLElement>('[data-align]')?.dataset.align
  return a === 'center' || a === 'right' ? a : 'left'
}

/** 左上角的大小選單。 */
function sizeMenu(labels: ImageResizeLabels, size: ImageSize | null, pick: (width: number | null) => void): HTMLElement {
  const menu = document.createElement('span')
  menu.className = 'sd-image-sizes'
  menu.dataset.testid = 'image-sizes'
  menu.contentEditable = 'false'
  menu.setAttribute('role', 'group')
  const current: Preset | null = !size ? 'original' : size.height ? null
    : ((Object.keys(IMAGE_SIZE_PRESETS) as (keyof typeof IMAGE_SIZE_PRESETS)[]).find((k) => IMAGE_SIZE_PRESETS[k] === size.width) ?? null)
  for (const p of ['small', 'medium', 'large', 'original'] as const) {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = labels[p]
    b.dataset.testid = `image-size-${p}`
    b.setAttribute('aria-pressed', String(p === current))
    // mousedown 不讓 CodeMirror 移動游標、搶走焦點；選了就寫回原文
    b.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
    })
    b.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      if (p !== current) pick(p === 'original' ? null : IMAGE_SIZE_PRESETS[p])
    })
    menu.appendChild(b)
  }
  return menu
}
