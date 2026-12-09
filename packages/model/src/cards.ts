// 複習卡片的語法：正文裡哪些東西是卡片。編輯器的顯示、「複習」頁、Rust 的初步篩選（crates/core/src/cards.rs）都照這份規則。
// 設計見 docs/architecture.md 4.9。這個檔案不依賴 Yjs（編輯器直接用 `@share-doc/model/cards`）。
//
// - 問答：一行裡的 `問題 :: 答案`（`::` 兩邊要有空白，所以 `std::vec` 不算）。清單、引文、標題裡都可以。
// - 挖空：一行裡的 `{{答案}}`（也認 Anki 的 `{{c1::答案}}`）。一行一張卡片，這一行所有的空一起蓋住。
// - 摘錄：「摘錄到筆記」寫的引文（最後一行是 `> — [位置](book:…)`，見 app-shell 的 book-notes.ts）。
// - 程式碼區塊、行內程式碼、表格裡的不算。同一行有 `::` 又有 `{{}}` 時是問答。
//
// 卡片沒有另外存 ID：用「哪一頁 + 種類 + 問題的文字」算出來（cardKey）。改了答案進度還在；改了問題就是一張新的卡片。

export type CardKind = 'qa' | 'cloze' | 'excerpt'

export interface Card {
  /** 複習進度用這個認卡片。 */
  key: string
  kind: CardKind
  /** 問答是問題；挖空是整行（還帶著 `{{}}`，用 clozeParts 拆）；摘錄是引文。 */
  front: string
  /** 問答的答案；摘錄是書裡的位置（連結的文字）；挖空是空字串。 */
  back: string
  /** 在正文的第幾行（從 0 算；摘錄是引文的第一行）。 */
  line: number
  /** 摘錄連回書裡的連結（`book:…`）。 */
  href?: string
}

export const QA_SEPARATOR = ' :: '

const FENCE = /^\s*(```|~~~)/
const QUOTE = /^\s*>\s?/
/** 清單符號（含待辦的 `[ ]`）和標題的 `#`。 */
const PREFIX = /^\s*(?:(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?|#{1,6}\s+)?/
const CLOZE = /\{\{(?:c\d+::)?([^{}]*?[^{}\s][^{}]*?)\}\}/g
const EXCERPT_SOURCE = /^—\s*\[((?:\\.|[^\]\\])*)\]\((book:[^)\s]+)\)\s*$/

/** 行內程式碼換成一樣長的空白（位置不變），裡面的 `::`、`{{` 就不會被當成卡片。 */
function maskCode(line: string): string {
  return line.replace(/(`+)[^`]*?\1/g, (m) => ' '.repeat(m.length))
}

export interface LineCard {
  kind: 'qa' | 'cloze'
  /** 內容從哪裡開始（清單符號、引文的 `>`、標題的 `#` 後面）。 */
  start: number
  /** 問答：` :: ` 在這一行的位置。 */
  separator?: number
  /** 挖空：每個 `{{…}}` 的範圍和裡面答案的範圍。 */
  clozes?: { from: number; to: number; innerFrom: number; innerTo: number }[]
}

/** 這一行（不在程式碼區塊裡）是不是卡片，以及記號的位置。編輯器用它畫樣式。 */
export function lineCard(line: string): LineCard | null {
  const quote = QUOTE.exec(line)?.[0].length ?? 0
  const start = quote + PREFIX.exec(line.slice(quote))![0].length
  if (line.slice(start).trimStart().startsWith('|')) return null // 表格
  const masked = maskCode(line)
  const sep = masked.indexOf(QA_SEPARATOR, start)
  if (sep >= 0) {
    return line.slice(start, sep).trim() && line.slice(sep + QA_SEPARATOR.length).trim() ? { kind: 'qa', start, separator: sep } : null
  }
  const clozes: NonNullable<LineCard['clozes']> = []
  CLOZE.lastIndex = start
  for (let m = CLOZE.exec(masked); m; m = CLOZE.exec(masked)) {
    const innerTo = m.index + m[0].length - 2
    clozes.push({ from: m.index, to: m.index + m[0].length, innerFrom: innerTo - m[1]!.length, innerTo })
  }
  return clozes.length ? { kind: 'cloze', start, clozes } : null
}

/** 挖空卡片拆成一段一段：`blank` 的是要回想的答案。 */
export function clozeParts(front: string): { text: string; blank: boolean }[] {
  const out: { text: string; blank: boolean }[] = []
  let at = 0
  for (const c of lineCard(front)?.clozes ?? []) {
    if (c.from > at) out.push({ text: front.slice(at, c.from), blank: false })
    out.push({ text: front.slice(c.innerFrom, c.innerTo), blank: true })
    at = c.to
  }
  if (at < front.length) out.push({ text: front.slice(at), blank: false })
  return out
}

const squash = (s: string) => s.replace(/\s+/g, ' ').trim()

/** cyrb53：53 位元的字串雜湊（同步、夠分散；不是密碼學用途）。 */
function hash(s: string): string {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 2654435761)
    h2 = Math.imul(h2 ^ c, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)
}

/** 卡片的 ID：哪一頁 + 種類 + 問題的文字（空白的差異不算）。 */
export const cardKey = (docId: string, kind: CardKind, question: string) => hash(`${docId}\n${kind}\n${squash(question)}`)

/** 一份正文裡的卡片（照正文的順序；同一頁裡問題一樣的只算第一張）。 */
export function parseCards(docId: string, body: string): Card[] {
  const lines = body.split('\n')
  const out: Card[] = []
  const seen = new Set<string>()
  const push = (c: Omit<Card, 'key'>, question: string) => {
    const key = cardKey(docId, c.kind, question)
    if (seen.has(key)) return
    seen.add(key)
    out.push({ key, ...c })
  }
  const fromLine = (line: string, i: number) => {
    const c = lineCard(line)
    if (c?.kind === 'qa') {
      const front = line.slice(c.start, c.separator).trim()
      push({ kind: 'qa', front, back: line.slice(c.separator! + QA_SEPARATOR.length).trim(), line: i }, front)
    } else if (c) {
      const front = line.slice(c.start).trim()
      push({ kind: 'cloze', front, back: '', line: i }, clozeParts(front).map((p) => p.text).join(''))
    }
  }
  let fence: string | null = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const marker = FENCE.exec(line)?.[1] ?? null
    if (fence ? marker === fence : marker) {
      fence = fence ? null : marker
      continue
    }
    if (fence) continue
    if (!QUOTE.test(line)) {
      fromLine(line, i)
      continue
    }
    // 一整段引文：最後一行是連回書裡的連結就是摘錄，不然每一行各自看
    let end = i
    while (end + 1 < lines.length && QUOTE.test(lines[end + 1]!)) end++
    const quote = lines.slice(i, end + 1).map((l) => l.replace(QUOTE, ''))
    const source = EXCERPT_SOURCE.exec(quote.at(-1)!.trim())
    const text = source ? quote.slice(0, -1).join('\n').trim() : ''
    if (source && text) {
      push({ kind: 'excerpt', front: text, back: source[1]!.replace(/\\([\\[\]])/g, '$1'), line: i, href: source[2]! }, text)
    } else if (!source) {
      for (let j = i; j <= end; j++) fromLine(lines[j]!, j)
    }
    i = end
  }
  return out
}
