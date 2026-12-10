// 書和筆記、AI 之間的連接：連回書裡某個位置的連結、摘錄寫進讀書筆記、閱讀器把「正在讀的部分」交給 AI 對話。
// 設計見 docs/architecture.md 3.7。
import type { DocRegistry } from '@share-doc/host-api'
import { createNode, isInTrash, type TreeNode } from '@share-doc/model'
import type * as Y from 'yjs'
import { create } from 'zustand'
import { bookPage, bookTitle, useBooks, type BookMeta, type BookPosition } from './books'
import type { BookNav } from './ai/book'

// ── 連回書裡的位置 ──
//
// 筆記裡寫成一般的 Markdown 連結：`[第三章 · 35%](book:<書的 ID 前 40 個字元>#i=2&f=0.350)`。
// - 只取 ID 的前 40 個字元：blob 回收把正文裡任何「剛好 64 個十六進位字元」的片段都當成 blob ID（gc.rs），完整的 ID 會被誤認。
// - `i` 是第幾章（PDF 是第幾頁，從 0 算）、`f` 是那一章（頁）的哪裡（0–1）。
// - 書只在加入它的那台電腦：別的裝置（和 Web 版）點了會說明這本書不在這裡。

export const BOOK_LINK_PREFIX = 'book:'
const SHORT_ID = 40

export const isBookLink = (href: string) => href.startsWith(BOOK_LINK_PREFIX)

export function formatBookLink(bookId: string, position: BookPosition | null): string {
  const base = `${BOOK_LINK_PREFIX}${bookId.slice(0, SHORT_ID)}`
  return position ? `${base}#i=${position.index}&f=${clamp01(position.fraction).toFixed(3)}` : base
}

export function parseBookLink(href: string): { id: string; position: BookPosition | null } | null {
  const m = /^book:([0-9a-f]{8,64})(?:#(.*))?$/.exec(href.trim())
  if (!m) return null
  const params = new URLSearchParams(m[2] ?? '')
  const index = Number(params.get('i'))
  const position = params.has('i') && Number.isInteger(index) && index >= 0 ? { index, fraction: clamp01(Number(params.get('f') ?? 0)) } : null
  return { id: m[1]!, position }
}

const clamp01 = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0)

/** 位置放在網址的第三段（`#/<工作區>/:book:<ID>/<位置>`，跟資料列同一個位置）。 */
export const positionToRow = (p: BookPosition) => `i${p.index}-f${Math.round(clamp01(p.fraction) * 1000)}`
export function rowToPosition(row: string | null | undefined): BookPosition | null {
  const m = /^i(\d+)-f(\d{1,4})$/.exec(row ?? '')
  return m ? { index: Number(m[1]), fraction: clamp01(Number(m[2]) / 1000) } : null
}

/** 用連結裡的 ID（可能只有前面一段）找這台裝置上的書。 */
export async function findBook(idOrPrefix: string): Promise<BookMeta | null> {
  if (useBooks.getState().books === null) await useBooks.getState().refresh()
  return useBooks.getState().books?.find((b) => b.id.startsWith(idOrPrefix)) ?? null
}

/** 點了筆記裡的書連結：打開那本書的那個位置（這台裝置沒有這本書時，閱讀頁會說明）。 */
export async function openBookLink(href: string, nav: { open: (page: string) => void; openRow: (page: string, row: string) => void }): Promise<boolean> {
  const link = parseBookLink(href)
  if (!link) return false
  const book = await findBook(link.id)
  const page = bookPage(book?.id ?? link.id)
  if (link.position) nav.openRow(page, positionToRow(link.position))
  else nav.open(page)
  return true
}

// ── 摘錄 ──

const CJK = /[　-〿぀-ヿ㐀-鿿豈-﫿＀-￯]/

/**
 * 整理選取的文字：PDF 的文字圖層每一行後面都有換行，接回同一段（中日韓文字之間不加空白，英文補一個空白、行尾的連字號接回去）；
 * 空一行以上的才當成分段。
 */
export function tidySelection(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split(/\n[ \t]*\n+/)
    .map((para) =>
      para
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .reduce((out, line) => {
          if (!out) return line
          if (/[A-Za-z]-$/.test(out) && /^[a-z]/.test(line)) return out.slice(0, -1) + line
          return CJK.test(out.at(-1)!) || CJK.test(line[0]!) ? out + line : `${out} ${line}`
        }, ''),
    )
    .filter(Boolean)
    .join('\n\n')
}

const escapeLabel = (s: string) => s.replace(/([\\[\]])/g, '\\$1')

/** 一則摘錄的 Markdown：引文，下面一行連回書裡的位置。 */
export function excerptMarkdown(e: { text: string; label: string; link: string }): string {
  const quote = e.text
    .split('\n')
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n')
  return `${quote}\n>\n> — [${escapeLabel(e.label)}](${e.link})\n`
}

/** 一張截圖的 Markdown：圖片，下面是那個範圍的文字（圖片裡的字搜尋不到、AI 也讀不到）和連回書裡的位置。 */
export function captureMarkdown(e: { blobId: string; text: string; label: string; link: string }): string {
  // 圖片的替代文字裡 `|` 後面是大小（`![圖|300](…)`），標籤裡不能有
  const alt = e.label.replace(/[|\[\]]/g, ' ').replace(/[ \t\r\n]+/g, ' ').trim()
  const image = `![${alt}](blob:${e.blobId})\n`
  return e.text ? `${image}\n${excerptMarkdown(e)}` : `${image}\n— [${escapeLabel(e.label)}](${e.link})\n`
}

const noteKey = (workspace: string, bookId: string) => `sd:book-note:${workspace}:${bookId}`

/**
 * 這本書的讀書筆記（跟書同名的筆記）：記得上次用的那一篇；沒有（或被刪了）就找同名的筆記，再沒有就建一篇。
 * 記在這台裝置（書本來就只在這台裝置）。
 */
export function ensureBookNote(workspace: { id: string; doc: Y.Doc; tree: Map<string, TreeNode> }, book: BookMeta): { id: string; created: boolean } {
  const usable = (id: string | null | undefined) => {
    const n = id ? workspace.tree.get(id) : undefined
    return n && n.kind === 'note' && !isInTrash(workspace.tree, n.id) ? n.id : null
  }
  const title = bookTitle(book)
  const want = title.trim().toLocaleLowerCase()
  const key = noteKey(workspace.id, book.id)
  const remembered = usable(localStorage.getItem(key))
  const sameTitle = remembered ?? [...workspace.tree.values()].filter((n) => n.title.trim().toLocaleLowerCase() === want && usable(n.id)).sort((a, b) => a.created - b.created)[0]?.id ?? null
  const id = sameTitle ?? createNode(workspace.doc, { kind: 'note', title })
  localStorage.setItem(key, id)
  return { id, created: !sameTitle }
}

/** 把一段 Markdown 接在筆記最後面（前面留一個空行）。 */
export async function appendToNote(registry: DocRegistry, noteId: string, markdown: string) {
  const doc = await registry.acquire(noteId)
  try {
    const body = doc.getText('body')
    const current = body.toString()
    const gap = current.length === 0 ? '' : current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n'
    body.insert(current.length, `${gap}${markdown.endsWith('\n') ? markdown : `${markdown}\n`}`)
    await registry.flush()
  } finally {
    registry.release(noteId)
  }
}

// ── 閱讀器 → AI 對話 ──

/** 正在讀的部分（EPUB 是這一章，PDF 是這一頁和前後幾頁）。 */
export interface ReadingPart {
  /** 「第三章　開始」「第 12–16 頁」。 */
  label: string
  /** 沒有文字（掃描版的 PDF）時是空字串。 */
  text: string
  /** 使用者正在看的那一頁（章）本身沒有文字：掃描頁、整頁是圖。前後幾頁有字時 `text` 不是空的，所以另外記。 */
  noTextHere?: boolean
}

export interface OpenReader {
  bookId: string
  title: string
  read: () => Promise<ReadingPart>
  /** 給 AI 對話翻頁用（`turn_page` 工具）。 */
  nav: BookNav
}

/** 現在開著的閱讀器（AI 面板的「頁面」分頁把它當成目前的頁面）；要塞進輸入框的東西（選取的文字、截圖）。 */
export const useReader = create<{
  current: OpenReader | null
  /** 每要求一次加一：AI 對話看到變了就把 `ask` 放進輸入框。 */
  askSeq: number
  ask: { text: string; images: Blob[] }
  /** 把閱讀區現在的畫面擷取成 PNG（只有桌面版有）；閱讀區被擠到看不見時是 null。 */
  capture: (() => Promise<Blob | null>) | null
}>(() => ({ current: null, askSeq: 0, ask: { text: '', images: [] }, capture: null }))

/**
 * 正在讀的這一頁沒有文字（掃描版、整頁是圖）時，把目前的畫面擷取下來，問 AI 時自動附上；
 * 有文字、不能擷取（Web 版、閱讀區看不見）是 null。
 */
export async function viewWhenNoText(): Promise<Blob | null> {
  const { current, capture } = useReader.getState()
  if (!current || !capture) return null
  try {
    const part = await current.read()
    if (part.text.trim() && !part.noTextHere) return null
    return await capture()
  } catch {
    return null
  }
}

/** 把選取的文字（引用的格式）和圖片放進 AI 對話的輸入框，讓使用者接著打問題。 */
export function askAboutBook(input: { text?: string; images?: Blob[] }) {
  const quote = (input.text ?? '')
    .split('\n')
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n')
  useReader.setState((s) => ({ askSeq: s.askSeq + 1, ask: { text: input.text ? `${quote}\n\n` : '', images: input.images ?? [] } }))
}
