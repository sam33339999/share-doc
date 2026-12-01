// 圖片和 GIF 的大小：寫在說明文字後面，跟 Obsidian 一樣 —— `![說明|300](網址)`（寬 300px）、`![說明|300x200](網址)`（寬 × 高）。
// 沒寫就是原本的大小（太寬時縮到跟版面一樣寬）。拖曳右下角的把手調整時只寫寬度，高度照比例。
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

/** 把說明文字裡的大小換成新的寬度：回傳要改的範圍（給 CodeMirror 或 Y.Text 用）。 */
export function resizeImageEdit(text: string, from: number, width: number): { from: number; to: number; insert: string } | null {
  const alt = imageAltAt(text, from)
  if (!alt) return null
  const inTable = /^\s*\|/.test(text.slice(text.lastIndexOf('\n', from - 1) + 1, from))
  const { alt: plain } = parseImageAlt(alt.raw.replace(/\\\|/g, '|'))
  const insert = formatImageAlt(inTable ? plain.replace(/\|/g, '\\|') : plain, { width: clampWidth(width), height: null }, inTable)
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
  text: string, line: number, src: string, nth: number, width: number, normalize: (url: string) => string,
): { from: number; to: number; insert: string } | null {
  const at = findImageInSource(text, line, src, nth, normalize)
  return at === null ? null : resizeImageEdit(text, at, width)
}

export function clampWidth(w: number) {
  return Math.max(MIN_IMAGE_WIDTH, Math.min(MAX_IMAGE_SIZE, Math.round(w)))
}

/**
 * 在圖片（或 GIF 播放器）外框的右下角加一個拖曳把手。拖曳時即時改變寬度，放開時呼叫 `commit(新寬度)`。
 * `media()` 回傳真正顯示內容的元素（img、canvas），量它的寬度、拖曳時改它的寬度。
 */
export function attachImageResizer(wrap: HTMLElement, media: () => HTMLElement | null, commit: (width: number) => void): () => void {
  wrap.classList.add('sd-image-resizable')
  const handle = document.createElement('span')
  handle.className = 'sd-resize-handle'
  handle.dataset.testid = 'image-resize'
  handle.contentEditable = 'false'
  wrap.appendChild(handle)
  const down = (e: PointerEvent) => {
    const el = media()
    if (!el || e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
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
      width = Math.min(max, Math.max(MIN_IMAGE_WIDTH, startW + ev.clientX - startX))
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
}
