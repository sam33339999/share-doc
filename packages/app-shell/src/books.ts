// 書架：電子書只存在這台裝置（renderer 的 IndexedDB `sd-books`），不進工作區、不同步、不匯出、MCP 讀不到。
// 設計見 docs/architecture.md 3.7。
//
// - 只有桌面版有（`host.platform === 'desktop'`）；Web 版沒有入口，路由也不顯示。
// - 書的 ID 是檔案內容的 SHA-256：同一個檔案在另一台電腦加進書架，ID 一樣（之後筆記連回書裡的位置靠它認書）。
// - 書目資料（`books`）和檔案本體（`files`）分開存：列書架時不用把每本書的檔案讀進記憶體。
// - 書架不分工作區；開多個視窗時寫入後用 BroadcastChannel 通知其他視窗重讀。
import { create } from 'zustand'

/** 書架在網址裡的頁面 ID（不是檔案樹的節點；`:` 不會出現在節點 ID 裡）。 */
export const BOOKS_PAGE = ':books'
const BOOK_PREFIX = ':book:'
/** 某一本書的閱讀頁。 */
export const bookPage = (id: string) => `${BOOK_PREFIX}${id}`
export const bookIdOf = (page: string | null | undefined): string | null => (page?.startsWith(BOOK_PREFIX) ? page.slice(BOOK_PREFIX.length) || null : null)
/** 不是檔案樹節點的頁面（我的任務、尋找與問答、書架、書）。 */
export const isSpecialPage = (page: string) => page.startsWith(':')

export type BookFormat = 'epub' | 'pdf'

/** 讀到哪：第幾章（PDF 是第幾頁；從 0 算）和那一章（頁）捲到多少（0–1）。 */
export interface BookPosition {
  index: number
  fraction: number
}

export interface BookMeta {
  id: string
  format: BookFormat
  title: string
  author: string
  /** 原本的檔名（沒有書名時顯示它）。 */
  fileName: string
  size: number
  added: number
  /** 最後一次打開的時間；還沒打開過是 null。 */
  opened: number | null
  position: BookPosition | null
  /** 整本讀到多少（0–1），書架上顯示用。 */
  progress: number
  cover: Blob | null
}

/** `not-book`：不是 EPUB 也不是 PDF；`encrypted`：EPUB 有 DRM；`password`：PDF 要密碼。 */
export type AddBookError = 'not-book' | 'encrypted' | 'password' | 'broken'
export type AddBookResult = { ok: true; book: BookMeta; existed: boolean } | { ok: false; error: AddBookError }

const clamp01 = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0)

/** 整本的進度：前面讀完的章，加上這一章讀到的比例。 */
export function bookProgress(position: BookPosition | null, chapters: number): number {
  if (!position || chapters <= 0) return 0
  return clamp01((Math.min(position.index, chapters - 1) + clamp01(position.fraction)) / chapters)
}

/** 書架的順序：最近讀的在前面，還沒讀過的照加入的時間（新的在前）。 */
export function sortBooks(books: readonly BookMeta[]): BookMeta[] {
  return [...books].sort((a, b) => (b.opened ?? 0) - (a.opened ?? 0) || b.added - a.added || a.title.localeCompare(b.title))
}

/** pdf.js 附的字元對照表、標準字型放在哪（桌面版建置時複製到 index.html 旁邊的 `pdfjs/`）。 */
export const pdfAssetsUrl = () => new URL('pdfjs/', document.baseURI).href

/** PDF 的「標題」欄位常常是轉檔軟體自己填的（`Microsoft Word - 報告.doc`、`untitled`）：這種不用，改顯示檔名。 */
export function usablePdfTitle(title: string): string {
  const t = title.trim()
  return /^(untitled|microsoft word - |powerpoint presentation$)/i.test(t) || /\.(docx?|pptx?|indd|pdf|qxd|tex|dvi)$/i.test(t) ? '' : t
}

/** 顯示用的書名：沒有書名就用檔名（去掉副檔名）。 */
export const bookTitle = (book: Pick<BookMeta, 'title' | 'fileName'>) => book.title.trim() || book.fileName.replace(/\.[A-Za-z0-9]+$/, '')

// ── 字體大小（記在這台裝置，所有書共用） ──

const FONT_KEY = 'sd:reader-font'
export const FONT_MIN = 70
export const FONT_MAX = 220
export const FONT_STEP = 10
export const FONT_DEFAULT = 110
export const clampFont = (n: number) => Math.min(FONT_MAX, Math.max(FONT_MIN, Number.isFinite(n) ? Math.round(n / FONT_STEP) * FONT_STEP : FONT_DEFAULT))

export const useReaderFont = create<{ size: number; set: (size: number) => void }>((set) => ({
  size: clampFont(Number((typeof localStorage !== 'undefined' && localStorage.getItem(FONT_KEY)) || FONT_DEFAULT)),
  set: (size) => {
    const next = clampFont(size)
    localStorage.setItem(FONT_KEY, String(next))
    set({ size: next })
  },
}))

// ── PDF 的縮放（記在這台裝置，所有書共用；100% 是頁面跟閱讀區一樣寬） ──

const ZOOM_KEY = 'sd:reader-zoom'
export const ZOOM_MIN = 50
export const ZOOM_MAX = 300
export const ZOOM_STEP = 10
export const clampZoom = (n: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number.isFinite(n) ? Math.round(n / ZOOM_STEP) * ZOOM_STEP : 100))

export const useReaderZoom = create<{ zoom: number; set: (zoom: number) => void }>((set) => ({
  zoom: clampZoom(Number((typeof localStorage !== 'undefined' && localStorage.getItem(ZOOM_KEY)) || 100)),
  set: (zoom) => {
    const next = clampZoom(zoom)
    localStorage.setItem(ZOOM_KEY, String(next))
    set({ zoom: next })
  },
}))

// ── IndexedDB ──

const DB_NAME = 'sd-books'
const BOOKS = 'books'
const FILES = 'files'

const request = <T>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })
const done = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })

let db: Promise<IDBDatabase> | null = null
const open = () =>
  (db ??= new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, 1)
    r.onupgradeneeded = () => {
      r.result.createObjectStore(BOOKS, { keyPath: 'id' })
      r.result.createObjectStore(FILES)
    }
    r.onsuccess = () => {
      r.result.onversionchange = () => {
        r.result.close()
        db = null
      }
      resolve(r.result)
    }
    r.onerror = () => {
      db = null
      reject(r.error)
    }
  }))

// 第一次用到書架時才開（import 這個檔案不應該有副作用）
let channel: BroadcastChannel | null = null
function listen() {
  if (channel || typeof BroadcastChannel === 'undefined') return
  channel = new BroadcastChannel('sd-books')
  channel.addEventListener('message', () => void useBooks.getState().refresh())
}

interface BooksState {
  /** null：還沒讀出來。 */
  books: BookMeta[] | null
  refresh: () => Promise<void>
}

export const useBooks = create<BooksState>((set) => ({
  books: null,
  refresh: async () => {
    listen()
    const s = (await open()).transaction(BOOKS, 'readonly').objectStore(BOOKS)
    set({ books: sortBooks(await request(s.getAll() as IDBRequest<BookMeta[]>)) })
  },
}))
/** 寫入之後：這個視窗和其他視窗的書架都重讀。 */
async function changed() {
  listen()
  channel?.postMessage(null)
  await useBooks.getState().refresh()
}

async function sha256(data: ArrayBuffer): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), (b) => b.toString(16).padStart(2, '0')).join('')
}

export async function getBook(id: string): Promise<BookMeta | null> {
  const s = (await open()).transaction(BOOKS, 'readonly').objectStore(BOOKS)
  return (await request(s.get(id) as IDBRequest<BookMeta | undefined>)) ?? null
}

/** 書的檔案本體；這台裝置沒有就是 null。 */
export async function getBookFile(id: string): Promise<Uint8Array | null> {
  const s = (await open()).transaction(FILES, 'readonly').objectStore(FILES)
  const blob = await request(s.get(id) as IDBRequest<Blob | undefined>)
  return blob ? new Uint8Array(await blob.arrayBuffer()) : null
}

/** 把一個檔案加進書架。已經有同一個檔案（內容相同）就回傳原本那本。 */
export async function addBook(file: File): Promise<AddBookResult> {
  const buffer = await file.arrayBuffer()
  const id = await sha256(buffer)
  const existing = await getBook(id)
  if (existing) return { ok: true, book: existing, existed: true }
  const base = { id, fileName: file.name, size: buffer.byteLength, added: Date.now(), opened: null, position: null, progress: 0 }
  let book: BookMeta
  const { looksLikePdf, openPdf, PdfError } = await import('@share-doc/media/pdf')
  if (looksLikePdf(new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 1024)))) {
    try {
      // pdf.js 會把交給它的資料拿走：給它一份複本，原本的留著存檔
      const pdf = await openPdf(new Uint8Array(buffer.slice(0)), { assetsUrl: pdfAssetsUrl() })
      try {
        book = { ...base, format: 'pdf', title: usablePdfTitle(pdf.info.title), author: pdf.info.author, cover: await pdf.cover(360) }
      } finally {
        pdf.close()
      }
    } catch (e) {
      return { ok: false, error: e instanceof PdfError && e.code === 'password' ? 'password' : 'broken' }
    }
  } else {
    const { EpubError, openEpub } = await import('@share-doc/media/epub')
    try {
      const epub = openEpub(new Uint8Array(buffer))
      const cover = epub.cover()
      book = { ...base, format: 'epub', title: epub.info.title, author: epub.info.author, cover: cover ? new Blob([cover.data as BlobPart], { type: cover.mime }) : null }
    } catch (e) {
      return { ok: false, error: e instanceof EpubError ? (e.code === 'not-epub' ? 'not-book' : e.code) : 'broken' }
    }
  }
  const tx = (await open()).transaction([BOOKS, FILES], 'readwrite')
  tx.objectStore(BOOKS).put(book)
  tx.objectStore(FILES).put(new Blob([buffer], { type: book.format === 'pdf' ? 'application/pdf' : 'application/epub+zip' }), id)
  await done(tx)
  await changed()
  return { ok: true, book, existed: false }
}

/** 改書目資料的幾個欄位（讀到哪、最後打開的時間）。書已經被移除就不做事。 */
async function patchBook(id: string, patch: Partial<BookMeta>) {
  const tx = (await open()).transaction(BOOKS, 'readwrite')
  const s = tx.objectStore(BOOKS)
  const book = await request(s.get(id) as IDBRequest<BookMeta | undefined>)
  if (book) s.put({ ...book, ...patch })
  await done(tx)
  if (book) await changed()
}

export const markBookOpened = (id: string) => patchBook(id, { opened: Date.now() })

/** 記住讀到哪。`chapters` 是這本書有幾章（算整本的進度）。 */
export const saveBookPosition = (id: string, position: BookPosition, chapters: number) =>
  patchBook(id, { position: { index: position.index, fraction: clamp01(position.fraction) }, progress: bookProgress(position, chapters) })

export async function removeBook(id: string) {
  const tx = (await open()).transaction([BOOKS, FILES], 'readwrite')
  tx.objectStore(BOOKS).delete(id)
  tx.objectStore(FILES).delete(id)
  await done(tx)
  await changed()
}
