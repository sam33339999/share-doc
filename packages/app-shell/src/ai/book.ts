// AI 對話翻書：書開著的時候，模型可以用 `turn_page` 工具翻到下一頁（章）、上一頁，或跳到第幾頁，
// 閱讀器跟著動，工具的結果是翻過去之後那裡的文字。規格見 docs/ai-chat-spec.md §12。
//
// - 單位跟閱讀器一樣：PDF 是頁，EPUB 是章（EPUB 一章是一整個捲動的頁面，模型拿到的本來就是整章）。
// - 翻的是使用者眼前的那個閱讀器：使用者看得到書在動，回答上面也列出翻到哪。
// - 讀到的內容只在那一次回答裡交給模型，不存進對話（跟 read_page、skill 一樣）。
import type { ToolHandler } from './client'

export const TURN_PAGE_TOOL = 'turn_page'
/** 一次翻頁最多回傳幾個字元（EPUB 的一章可能很長）。 */
export const TURN_PAGE_CHARS = 30_000
/** 系統提示裡目錄最多列幾項。 */
export const MAX_TOC_LISTED = 150
/** 書開著時一次回答最多幾輪工具（一輪可以翻一次；比平常多，「往後找講 X 的地方」才翻得到）。 */
export const BOOK_TOOL_ROUNDS = 12

export type BookUnit = 'page' | 'chapter'

/** 書裡的一個位置：第幾頁（章），從 0 算。 */
export interface BookLocation {
  index: number
  total: number
  /** 給人看的名稱：「第 12 頁」「第三章　開始」。 */
  label: string
}

/** 翻過去之後那裡的內容。沒有文字（掃描頁）時 `text` 是空的。 */
export interface BookPart {
  location: BookLocation
  text: string
}

/** 閱讀器給 AI 對話的翻頁介面（閱讀器開著時登記，見 book-notes.ts 的 `OpenReader.nav`）。 */
export interface BookNav {
  unit: BookUnit
  /** 現在在哪。 */
  where(): BookLocation
  /** 翻到第 `index`（從 0 算）頁（章），回傳那裡的內容。 */
  go(index: number): Promise<BookPart>
  /** 目錄（沒有就是空的）：每一項在第幾頁（章）。 */
  toc(): { label: string; index: number }[]
}

const oneLine = (s: string, max = 100) => {
  const flat = s.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/** 系統提示裡關於翻頁的段落。 */
export function bookInstructions(nav: BookNav): string[] {
  const at = nav.where()
  const unit = nav.unit
  const toc = nav.toc().slice(0, MAX_TOC_LISTED)
  const all = nav.toc().length
  return [
    `The user is reading this book in the app, and you can turn its ${unit}s for them with the ${TURN_PAGE_TOOL} tool. It moves the reader the user is looking at and returns the text at the new ${unit}. The book has ${at.total} ${unit}s; the user is on ${unit} ${at.index + 1}.`,
    `Use it when the user asks you to go somewhere in the book (next, previous, a ${unit} number, a section by name), or when the answer needs text beyond what is included below (for example "summarize the next ${unit}", "keep reading", "find where it explains X"). Do not turn ${unit}s when the included content already answers the question.`,
    `You can turn several times in one answer, one ${unit} per call. The user's view moves with every call: when the user only wanted information from elsewhere (not to go there), finish by turning back to ${unit} ${at.index + 1}; otherwise leave the reader where you ended. Say briefly where the reader is now.`,
    ...(toc.length
      ? ['', `Table of contents (${unit} number: title):`, ...toc.map((i) => `- ${i.index + 1}: ${oneLine(i.label)}`), ...(all > toc.length ? [`[… ${all - toc.length} more entries not listed]`] : [])]
      : []),
  ]
}

/**
 * 要翻到哪（從 0 算）。`number` 是從 1 算的頁（章）碼，優先；不然看 `direction`。
 * 沒給、超出範圍、已經在頭尾時丟錯（訊息交給模型）。
 */
export function turnTarget(input: { direction?: unknown; number?: unknown }, at: BookLocation, unit: BookUnit): number {
  const n = typeof input.number === 'number' || (typeof input.number === 'string' && input.number.trim() !== '') ? Number(input.number) : Number.NaN
  if (Number.isFinite(n)) {
    if (!Number.isInteger(n) || n < 1 || n > at.total) throw new Error(`There is no ${unit} ${String(input.number)}: the book has ${unit}s 1–${at.total}.`)
    return n - 1
  }
  if (input.direction === 'next') {
    if (at.index >= at.total - 1) throw new Error(`Already on the last ${unit} (${at.total} of ${at.total}).`)
    return at.index + 1
  }
  if (input.direction === 'previous') {
    if (at.index <= 0) throw new Error(`Already on the first ${unit}.`)
    return at.index - 1
  }
  throw new Error(`Give either direction ("next" or "previous") or number (1–${at.total}).`)
}

/** `turn_page` 的結果：翻到哪了，和那裡的文字。 */
export function turnedText(part: BookPart, unit: BookUnit): string {
  const { location: at } = part
  const head = `Now on ${unit} ${at.index + 1} of ${at.total}${at.label ? ` ("${oneLine(at.label)}")` : ''}. The reader the user sees has moved there.`
  const text = part.text.trim()
  if (!text) return `${head}\n\n(This ${unit} has no extractable text, for example a scanned page or a full-page image. You cannot see it; tell the user, who can attach a screenshot with the camera button next to the chat input.)`
  const cut = text.length > TURN_PAGE_CHARS
  return `${head}\n\n${cut ? text.slice(0, TURN_PAGE_CHARS) : text}${cut ? `\n[… cut off: ${text.length - TURN_PAGE_CHARS} more characters in this ${unit}]` : ''}`
}

/** `turn_page` 工具。`onTurned` 拿到每次翻到哪（畫面上列出來）。 */
export function turnPageTool(nav: BookNav, onTurned?: (callId: string, at: BookLocation) => void): ToolHandler {
  const unit = nav.unit
  return {
    def: {
      name: TURN_PAGE_TOOL,
      description: `Turn the ${unit} of the book the user has open, and get the text at the new ${unit}. Give direction to move one ${unit}, or number to jump. The reader on the user's screen moves too.`,
      parameters: {
        type: 'object',
        properties: {
          direction: { type: 'string', enum: ['next', 'previous'], description: `Move one ${unit} forward or back.` },
          number: { type: 'integer', description: `Jump to this ${unit} number (1-based). Takes precedence over direction.` },
        },
      },
    },
    run: async (input, { call }) => {
      const part = await nav.go(turnTarget(input, nav.where(), unit))
      onTurned?.(call.id, part.location)
      return turnedText(part, unit)
    },
  }
}
