// 文字格式用到的幾個行內 HTML 標籤：底線、螢光筆、文字顏色。
//
// Markdown 沒有底線和顏色，所以跟 Obsidian、Typora 一樣用 HTML 寫：
//   <u>底線</u>、<mark>螢光筆</mark>、<span style="color: #d44c47">紅字</span>
// 這樣存成 .md、推到 GitHub 或用別的編輯器打開都還看得懂。
//
// 預覽（markdown-it，`html: false`）和混合模式都只認得這裡列的寫法，而且只認得同一行裡成對的標籤；
// 其他 HTML 照樣跳脫成文字。輸出的 HTML 由我們自己重新產生（顏色只接受 #hex 或英文顏色名稱），不會把原文直接放進頁面。

/**
 * 文字顏色：選單上的顏色。存的是淺色主題的色碼；深色主題換成 `dark`
 * （packages/ui-kit/src/styles/preview.css 用 data-color 對應，改這裡要一起改，測試會檢查）。
 */
export const TEXT_COLORS = [
  { name: 'gray', light: '#787774', dark: '#9b9b9b' },
  { name: 'brown', light: '#9f6b53', dark: '#ba856f' },
  { name: 'orange', light: '#d9730d', dark: '#c77d48' },
  { name: 'yellow', light: '#cb912f', dark: '#ca984d' },
  { name: 'green', light: '#448361', dark: '#529e72' },
  { name: 'blue', light: '#337ea9', dark: '#5e87c9' },
  { name: 'purple', light: '#9065b0', dark: '#9d68d3' },
  { name: 'pink', light: '#c14c8a', dark: '#d15796' },
  { name: 'red', light: '#d44c47', dark: '#df5452' },
] as const

export type TextColorName = (typeof TEXT_COLORS)[number]['name']

export type InlineTagName = 'u' | 'mark' | 'span'

export interface InlineTag {
  name: InlineTagName
  open: boolean
  /** span 的顏色（已經檢查過，可以直接放進 style）。 */
  color?: string
  /** 在輸入字串裡的位置。 */
  from: number
  to: number
}

const COLOR = /^(#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6}|[a-zA-Z]{3,20})$/
const TAG = /<(u|mark)>|<\/(u|mark|span)>|<span style="color:\s*([^";<>]{1,30}?)\s*;?">/y

/** 從 `pos` 開始是不是一個認得的標籤。 */
export function matchInlineTag(src: string, pos: number): InlineTag | null {
  TAG.lastIndex = pos
  const m = TAG.exec(src)
  if (!m) return null
  const to = pos + m[0].length
  if (m[1]) return { name: m[1] as InlineTagName, open: true, from: pos, to }
  if (m[2]) return { name: m[2] as InlineTagName, open: false, from: pos, to }
  const color = m[3]!.trim()
  return COLOR.test(color) ? { name: 'span', open: true, color, from: pos, to } : null
}

/**
 * 換行：`<br>`、`<br/>`、`<br />`。表格的格子裡只能這樣換行（一列只能寫一行），AI 產生或從別處貼來的 Markdown 也常這樣寫，
 * 所以預覽和混合模式都把它當成換行（程式碼裡的不算）。
 */
const BREAK = /<br\s*\/?>/iy

/** 從 `pos` 開始是不是 `<br>`；是的話回傳結尾的位置，不是回傳 -1。 */
export function matchBreakTag(src: string, pos: number): number {
  BREAK.lastIndex = pos
  const m = BREAK.exec(src)
  return m ? pos + m[0].length : -1
}

/** 一對標籤：開頭、結尾，中間是內容。 */
export interface InlineTagPair {
  open: InlineTag
  close: InlineTag
}

/**
 * 把一段文字（一行）裡的標籤配對。沒有配對到的不算（照原文顯示）。交錯的（`<u><mark></u></mark>`）只留下合法巢狀的部分。
 */
export function pairInlineTags(tags: InlineTag[]): InlineTagPair[] {
  const pairs: InlineTagPair[] = []
  const stack: InlineTag[] = []
  for (const t of tags) {
    if (t.open) {
      stack.push(t)
      continue
    }
    // 從堆疊上找最近的同名開頭；中間沒關掉的那些就當成沒配對
    const i = stack.findLastIndex((o) => o.name === t.name)
    if (i < 0) continue
    pairs.push({ open: stack[i]!, close: t })
    stack.length = i
  }
  return pairs.sort((a, b) => a.open.from - b.open.from)
}

/** 掃描一行文字裡所有認得的標籤。`skip(pos)` 回傳 true 的位置不找（例如行內程式碼裡面）。 */
export function scanInlineTags(line: string, skip?: (pos: number) => boolean): InlineTag[] {
  const out: InlineTag[] = []
  for (let i = line.indexOf('<'); i >= 0; i = line.indexOf('<', i + 1)) {
    if (skip?.(i)) continue
    const t = matchInlineTag(line, i)
    if (t) {
      out.push(t)
      i = t.to - 1
    }
  }
  return out
}

/** 選單上的顏色名稱（照色碼找，深淺色都算）；不是選單上的顏色回傳 null。 */
export function colorName(color: string): TextColorName | null {
  const c = color.toLowerCase()
  return TEXT_COLORS.find((x) => x.light === c || x.dark === c || x.name === c)?.name ?? null
}

const escapeAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

/** 預覽要輸出的 HTML（只用檢查過的值重新組出來）。 */
export function inlineTagHtml(t: InlineTag): string {
  if (!t.open) return `</${t.name}>`
  if (t.name !== 'span') return `<${t.name}>`
  const name = colorName(t.color!)
  return `<span class="sd-color"${name ? ` data-color="${name}"` : ''} style="color: ${escapeAttr(t.color!)}">`
}

/** 混合模式的 class 和屬性。 */
export function inlineTagMark(t: InlineTag): { class: string; attributes?: Record<string, string> } {
  if (t.name === 'u') return { class: 'cm-sd-u' }
  if (t.name === 'mark') return { class: 'cm-sd-mark' }
  const name = colorName(t.color!)
  return { class: 'cm-sd-color', attributes: { style: `color: ${t.color}`, ...(name ? { 'data-color': name } : {}) } }
}
