// 書架和電子書閱讀器（只有桌面版）。書存在這台裝置，見 ../books.ts；EPUB 的解析和章節的 HTML 見 @share-doc/media/epub。
//
// 閱讀器：一次顯示一章，放在不能跑腳本的沙盒 iframe（`sandbox="allow-same-origin"`）裡捲動閱讀。
// 同源所以外面可以讀它的 DOM：記住捲到哪、攔下連結（書裡的連結換章、外部連結交給系統瀏覽器）、把按鍵轉給 App 的快捷鍵。
import { GalleryVerticalEnd } from 'lucide-react'
import { cardsMarkdown } from '../ai/cards'
import { draftCards } from './CardsDialog'
import { useT } from '@share-doc/i18n'
import { resolveEpubPath, type Epub } from '@share-doc/media/epub'
import { PDF_LAYER_CSS, type Pdf, type PdfTocItem } from '@share-doc/media/pdf'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@share-doc/ui-kit/components/alert-dialog'
import { Button } from '@share-doc/ui-kit/components/button'
import { Popover, PopoverContent, PopoverTrigger } from '@share-doc/ui-kit/components/popover'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { AArrowDown, AArrowUp, BookOpen, ChevronLeft, ChevronRight, Highlighter, LibraryBig, List, NotebookPen, Plus, Sparkles, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import {
  addBook, bookPage, bookProgress, bookTitle, BOOKS_PAGE, FONT_MAX, FONT_MIN, FONT_STEP, getBook, getBookFile, markBookOpened, pdfAssetsUrl, removeBook, saveBookPosition,
  useBooks, useReaderFont, useReaderZoom, ZOOM_MAX, ZOOM_MIN, ZOOM_STEP, type BookMeta, type BookPosition,
} from '../books'
import { useAiChat } from '../ai/chat'
import type { BookNav } from '../ai/book'
import { appendToNote, askAboutBook, captureMarkdown, ensureBookNote, excerptMarkdown, formatBookLink, rowToPosition, tidySelection, useReader, type ReadingPart } from '../book-notes'
import { useHost } from '../host-context'
import { useNav } from '../stores'
import { useWorkspace } from '../workspace-context'
import { AiButton } from './AiChat'
import { AnnotateLayer, textInRect, type Capture } from './BookAnnotate'
import { useReadOnly } from './SyncPanel'

const ACCEPT = '.epub,.pdf,application/epub+zip,application/pdf'
const percent = (n: number) => Math.round(n * 100)
/** PDF 的閱讀區比這個還窄就當成被擠掉了（不重算版面）。 */
const MIN_VIEW_WIDTH = 160
/** 截圖存進筆記時，附上的那一塊文字最多幾個字。 */
const MAX_CAPTURE_TEXT = 2000
/** 前後幾頁有字、正在看的這一頁沒有時，交給模型的說明。 */
const NO_PAGE_TEXT = '(This page has no extractable text, for example a scanned page or a full-page figure. A screenshot of what the user sees is attached to their message when one could be taken.)'
/** 閱讀區比這個還窄（或矮）就不擷取：拍下來也看不出東西。 */
const MIN_VIEW = 80

function useObjectUrl(blob: Blob | null): string | null {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!blob) return setUrl(null)
    const u = URL.createObjectURL(blob)
    setUrl(u)
    return () => URL.revokeObjectURL(u)
  }, [blob])
  return url
}

function BookCard({ book, onOpen, onRemove }: { book: BookMeta; onOpen: () => void; onRemove: () => void }) {
  const t = useT()
  const cover = useObjectUrl(book.cover)
  const title = bookTitle(book)
  return (
    <li className="group relative flex w-36 flex-col gap-2" data-testid="book-card" data-book={book.id}>
      <button
        type="button"
        className="flex aspect-[2/3] w-full items-center justify-center overflow-hidden rounded-md border bg-muted shadow-sm transition hover:shadow-md focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        onClick={onOpen}
        aria-label={t('books.open', { title })}
        data-testid="book-open"
      >
        {cover ? (
          <img src={cover} alt="" className="size-full object-cover" data-testid="book-cover" />
        ) : (
          <span className="flex flex-col items-center gap-2 p-3 text-center text-xs text-muted-foreground">
            <BookOpen className="size-6" />
            <span className="line-clamp-4">{title}</span>
          </span>
        )}
      </button>
      {/* 一直看得到（不只 hover）：移除是這張卡片唯一的動作，藏起來就找不到 */}
      <Button
        variant="secondary"
        size="icon-xs"
        className="absolute top-1.5 right-1.5 opacity-70 shadow-sm hover:opacity-100"
        onClick={onRemove}
        aria-label={t('books.remove')}
        title={t('books.remove')}
        data-testid="book-remove"
      >
        <Trash2 />
      </Button>
      <div className="min-w-0">
        <div className="line-clamp-2 text-sm font-medium" title={title} data-testid="book-title">
          {title}
        </div>
        {book.author && (
          <div className="truncate text-xs text-muted-foreground" title={book.author} data-testid="book-author">
            {book.author}
          </div>
        )}
        <div className="text-xs text-muted-foreground" data-testid="book-progress">
          {book.opened === null ? t('books.unread') : t('books.progress', { percent: percent(book.progress) })}
        </div>
      </div>
    </li>
  )
}

/** 書架：這台裝置上的書。 */
export function BooksPage() {
  const t = useT()
  const open = useNav((s) => s.open)
  const { books, refresh } = useBooks()
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [confirm, setConfirm] = useState<BookMeta | null>(null)
  useEffect(() => void refresh(), [refresh])

  const add = async (files: File[]) => {
    if (files.length === 0 || busy) return
    setBusy(true)
    try {
      for (const file of files) {
        try {
          const r = await addBook(file)
          if (!r.ok) toast.error(t(`books.error.${r.error}`, { name: file.name }))
          else if (r.existed) toast.info(t('books.exists', { title: bookTitle(r.book) }))
          else toast.success(t('books.added', { title: bookTitle(r.book) }))
        } catch (e) {
          toast.error(t('error.generic', { message: String(e) }))
        }
      }
    } finally {
      setBusy(false)
    }
  }
  const hasFiles = (e: React.DragEvent) => e.dataTransfer.types.includes('Files')

  return (
    <div
      className={cn('h-full overflow-auto', dragging && 'bg-accent/40')}
      data-region="books"
      data-testid="books-page"
      onDragOver={(e) => {
        if (!hasFiles(e)) return
        e.preventDefault()
        setDragging(true)
      }}
      onDragLeave={(e) => e.currentTarget === e.target && setDragging(false)}
      onDrop={(e) => {
        if (!hasFiles(e)) return
        e.preventDefault()
        setDragging(false)
        void add(Array.from(e.dataTransfer.files))
      }}
    >
      <div className="mx-auto flex max-w-[980px] flex-col gap-6 px-8 py-8 max-md:px-4 max-md:py-5">
        <div className="flex flex-wrap items-center gap-3">
          <LibraryBig className="size-6 text-muted-foreground" />
          <h1 className="flex-1 text-2xl font-semibold">{t('books.title')}</h1>
          <Button size="sm" onClick={() => input.current?.click()} disabled={busy} data-testid="book-add">
            <Plus />
            {busy ? t('books.adding') : t('books.add')}
          </Button>
          <input
            ref={input}
            type="file"
            accept={ACCEPT}
            multiple
            hidden
            data-testid="book-file"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? [])
              e.target.value = ''
              void add(files)
            }}
          />
        </div>
        <p className="text-sm text-muted-foreground" data-testid="books-hint">
          {t('books.hint')}
        </p>
        {books === null ? (
          <p className="text-sm text-muted-foreground">{t('app.loading')}</p>
        ) : books.length === 0 ? (
          <p className="rounded-md border border-dashed px-6 py-12 text-center text-sm text-muted-foreground" data-testid="books-empty">
            {t('books.empty')}
          </p>
        ) : (
          <ul className="flex flex-wrap gap-x-6 gap-y-8" data-testid="books-list">
            {books.map((b) => (
              <BookCard key={b.id} book={b} onOpen={() => open(bookPage(b.id))} onRemove={() => setConfirm(b)} />
            ))}
          </ul>
        )}
      </div>
      <AlertDialog open={confirm !== null} onOpenChange={(o) => !o && setConfirm(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('books.removeTitle', { title: confirm ? bookTitle(confirm) : '' })}</AlertDialogTitle>
            <AlertDialogDescription>{t('books.removeBody')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => confirm && void removeBook(confirm.id)} data-testid="book-remove-confirm">
              {t('books.remove')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

/** App 現在是不是深色（跟著 <html> 的 `dark` class）。 */
function useDark(): boolean {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'))
  useEffect(() => {
    const o = new MutationObserver(() => setDark(document.documentElement.classList.contains('dark')))
    o.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
    return () => o.disconnect()
  }, [])
  return dark
}

/**
 * 閱讀器自己的樣式，放在書的樣式後面：字體大小、欄寬、跟著 App 的配色。
 * 直排的書（`writing-mode: vertical-rl`）先一律用橫排顯示：直排要橫向捲動，位置和滾輪都要另外處理。
 * 深色時書自己指定的文字、背景顏色都蓋掉（不然常常是黑字配深色背景）。
 */
export function readerCss(size: number, dark: boolean, fg: string, bg: string, font = 'system-ui, sans-serif'): string {
  return [
    // 字型：書沒有指定時用 App 的字型（瀏覽器預設的襯線字型跟整個 App 不搭）
    `html{font-family:${font};font-size:${size}% !important;color-scheme:${dark ? 'dark' : 'light'};background:${bg} !important;color:${fg};writing-mode:horizontal-tb !important}`,
    'body{max-width:44rem !important;margin:0 auto !important;padding:2rem 1.75rem 5rem !important;line-height:1.8;background:transparent !important;overflow-wrap:anywhere;writing-mode:horizontal-tb !important}',
    'img,svg,video{max-width:100% !important;height:auto}',
    dark ? `body,body *{color:${fg} !important;background-color:transparent !important;border-color:currentColor !important}a,a *{color:#8ab4f8 !important}` : '',
  ].join('\n')
}

type Loaded = { book: BookMeta; epub: Epub } | { book: BookMeta; pdf: Pdf }

/** 某一本書的閱讀頁。 */
export function BookReader({ id }: { id: string }) {
  const t = useT()
  const open = useNav((s) => s.open)
  const [state, setState] = useState<Loaded | 'loading' | 'missing' | 'error'>('loading')
  useEffect(() => {
    let alive = true
    let opened: Pdf | null = null
    setState('loading')
    void (async (): Promise<Loaded | 'missing'> => {
      const [book, file] = await Promise.all([getBook(id), getBookFile(id)])
      if (!book || !file) return 'missing'
      if (book.format === 'pdf') {
        const { openPdf } = await import('@share-doc/media/pdf')
        const pdf = await openPdf(file, { assetsUrl: pdfAssetsUrl() })
        if (alive) opened = pdf
        else pdf.close()
        return { book, pdf }
      }
      const { openEpub } = await import('@share-doc/media/epub')
      return { book, epub: openEpub(file) }
    })()
      .catch((e) => {
        console.warn('[books] 打不開', e)
        return 'error' as const
      })
      .then((next) => {
        if (!alive) return
        setState(next)
        if (typeof next !== 'string') void markBookOpened(id)
      })
    return () => {
      alive = false
      opened?.close()
    }
  }, [id])

  if (state === 'loading') return <div className="p-8 text-sm text-muted-foreground">{t('app.loading')}</div>
  if (typeof state === 'string') {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center" data-testid="book-missing">
        <BookOpen className="size-8 text-muted-foreground" />
        <p className="text-sm font-medium">{state === 'missing' ? t('books.missing') : t('books.openFailed')}</p>
        {state === 'missing' && <p className="max-w-md text-sm text-muted-foreground">{t('books.missingHint')}</p>}
        <Button variant="outline" size="sm" onClick={() => open(BOOKS_PAGE)} data-testid="book-back">
          {t('books.backToShelf')}
        </Button>
      </div>
    )
  }
  return 'pdf' in state ? <PdfReader key={id} book={state.book} pdf={state.pdf} /> : <EpubReader key={id} book={state.book} epub={state.epub} />
}

/** 選取的文字：內容、在畫面上的位置（視窗座標）、在書裡的位置。 */
interface Picked {
  text: string
  /** 選取範圍的水平中心、上緣、下緣。 */
  x: number
  top: number
  bottom: number
  position: BookPosition
  /** 連結上顯示的位置：「第三章　開始」「第 12 頁」。 */
  label: string
}

/** 選取文字後浮在旁邊的兩個動作。按下去時不能讓選取消失（mousedown 不做預設動作）。 */
function SelectionBar({ picked, onAsk, onExcerpt, onCards }: { picked: Picked; onAsk: () => void; onExcerpt: (() => void) | null; onCards: (() => void) | null }) {
  const t = useT()
  const above = picked.top > 96
  return (
    <div
      className="fixed z-40 flex -translate-x-1/2 items-center gap-0.5 rounded-md border bg-popover p-0.5 text-popover-foreground shadow-md"
      style={{ left: Math.min(innerWidth - 190, Math.max(190, picked.x)), top: above ? picked.top - 40 : picked.bottom + 8 }}
      onMouseDown={(e) => e.preventDefault()}
      data-testid="book-selection-bar"
    >
      <Button variant="ghost" size="sm" onClick={onAsk} data-testid="book-ask">
        <Sparkles />
        {t('books.ask')}
      </Button>
      <Button variant="ghost" size="sm" onClick={() => onExcerpt?.()} disabled={!onExcerpt} title={onExcerpt ? undefined : t('books.excerptReadOnly')} data-testid="book-excerpt">
        <NotebookPen />
        {t('books.excerpt')}
      </Button>
      <Button variant="ghost" size="sm" onClick={() => onCards?.()} disabled={!onCards} title={onCards ? undefined : t('books.excerptReadOnly')} data-testid="book-cards">
        <GalleryVerticalEnd />
        {t('review.ai.fromBook')}
      </Button>
    </div>
  )
}

/** 兩種閱讀器共用的動作：把選取的文字拿去問 AI、摘錄到這本書的讀書筆記。 */
function useBookActions(book: BookMeta) {
  const t = useT()
  const { host, registry } = useHost()
  const { doc, tree, info } = useWorkspace()
  const open = useNav((s) => s.open)
  const readOnly = useReadOnly()
  const title = bookTitle(book)
  const ask = (text: string) => {
    // 「頁面」分頁：對話屬於這本書，送出時附上正在讀的部分
    useAiChat.getState().setPanelOpen(true, 'page')
    askAboutBook({ text })
  }
  const excerpt = async (p: Picked) => {
    try {
      const note = ensureBookNote({ id: info.id, doc, tree }, book)
      await appendToNote(registry, note.id, excerptMarkdown({ text: p.text, label: `${title} · ${p.label}`, link: formatBookLink(book.id, p.position) }))
      toast.success(t(note.created ? 'books.excerptedNew' : 'books.excerpted', { title }), { action: { label: t('books.openNote'), onClick: () => open(note.id) } })
    } catch (e) {
      toast.error(t('error.generic', { message: String(e) }))
    }
  }
  /** 用 AI 把選取的文字出成複習卡片：確定之後加到這本書的讀書筆記最後面，下面附上連回書裡的位置。 */
  const cards = (p: Picked) =>
    draftCards({
      text: p.text,
      save: async (list) => {
        const note = ensureBookNote({ id: info.id, doc, tree }, book)
        await appendToNote(registry, note.id, `${cardsMarkdown(list)}\n\n— [${`${title} · ${p.label}`.replace(/([\\[\]])/g, '\\$1')}](${formatBookLink(book.id, p.position)})\n`)
        return t('review.ai.savedToNote', { count: list.length, title })
      },
    })
  const askImage = (image: Blob) => {
    useAiChat.getState().setPanelOpen(true, 'page')
    askAboutBook({ images: [image] })
  }
  /** 標示後的截圖存進讀書筆記：圖片（照一般的圖片存、同步）、那個範圍的文字（圖片裡的字搜尋不到）、連回書裡的位置。 */
  const saveCapture = async (image: Blob, where: { text: string; position: BookPosition; label: string }) => {
    try {
      const ref = await host.putBlob(new Uint8Array(await image.arrayBuffer()), 'image/png')
      const note = ensureBookNote({ id: info.id, doc, tree }, book)
      const label = `${title} · ${where.label}`
      await appendToNote(registry, note.id, captureMarkdown({ blobId: ref.id, text: where.text, label, link: formatBookLink(book.id, where.position) }))
      toast.success(t(note.created ? 'books.capturedNew' : 'books.captured', { title }), { action: { label: t('books.openNote'), onClick: () => open(note.id) } })
    } catch (e) {
      toast.error(t('error.generic', { message: String(e) }))
    }
  }
  const capturePage = useMemo(() => host.capturePage?.bind(host) ?? null, [host])
  return { ask, askImage, cards: readOnly ? null : cards, excerpt: readOnly ? null : excerpt, saveCapture: readOnly ? null : saveCapture, capturePage }
}

/** 閱讀器開著的時候登記自己：AI 面板的「頁面」分頁把這本書當成目前的頁面，送出問題時呼叫 `read` 拿正在讀的部分。 */
function useRegisterReader(book: BookMeta, read: () => Promise<ReadingPart>, nav: BookNav) {
  const latest = useRef({ read, nav })
  latest.current = { read, nav }
  useEffect(() => {
    const me = {
      bookId: book.id,
      title: bookTitle(book),
      read: () => latest.current.read(),
      // AI 對話翻頁（turn_page 工具）：每次都用最新的狀態
      nav: { unit: nav.unit, where: () => latest.current.nav.where(), go: (index: number) => latest.current.nav.go(index), toc: () => latest.current.nav.toc() },
    }
    useReader.setState({ current: me })
    return () => useReader.setState((s) => (s.current === me ? { current: null } : {}))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book.id])
}

interface TocEntry {
  label: string
  depth: number
  current: boolean
  go: () => void
}

/** 兩種閱讀器共用的外框：上面是回書架、書名、目錄、大小；下面是上一頁／下一頁和讀到哪。 */
function ReaderChrome(p: {
  book: BookMeta
  subtitle: string
  toc: TocEntry[]
  size: { text: string; smaller: string; larger: string; onSmaller: (() => void) | null; onLarger: (() => void) | null }
  nav: { prev: string; next: string; onPrev: (() => void) | null; onNext: (() => void) | null }
  position: ReactNode
  /** 浮在內容上面的東西（選取文字的工具列）。 */
  overlay?: ReactNode
  /** 「標示並截圖」要知道的：擷取的那一塊裡有什麼字、在書裡的哪裡。 */
  locate: (rect: DOMRect) => { text: string; position: BookPosition; label: string }
  children: ReactNode
}) {
  const t = useT()
  const open = useNav((s) => s.open)
  const [tocOpen, setTocOpen] = useState(false)
  const title = bookTitle(p.book)
  const actions = useBookActions(p.book)
  const [annotating, setAnnotating] = useState(false)
  const onCapture = async (shot: Capture, action: 'ask' | 'note') => {
    if (action === 'ask') actions.askImage(shot.image)
    else await actions.saveCapture?.(shot.image, p.locate(shot.rect))
    setAnnotating(false)
  }
  // AI 面板的「附上目前畫面」和沒有文字的頁面自動附圖：擷取整個閱讀區（看到什麼就是什麼，畫到一半的標示也在裡面）
  const view = useRef<HTMLDivElement>(null)
  const capturePage = actions.capturePage
  useEffect(() => {
    if (!capturePage) return
    const capture = async () => {
      const box = view.current?.getBoundingClientRect()
      // 視窗很小的時候 AI 面板會把閱讀區擠到沒有寬度
      if (!box || box.width < MIN_VIEW || box.height < MIN_VIEW) return null
      const png = await capturePage({ x: Math.round(box.left), y: Math.round(box.top), width: Math.round(box.width), height: Math.round(box.height) })
      return new Blob([png as BlobPart], { type: 'image/png' })
    }
    useReader.setState({ capture })
    return () => useReader.setState((s) => (s.capture === capture ? { capture: null } : {}))
  }, [capturePage])
  return (
    <div className="flex h-full flex-col" data-region="book-reader" data-testid="book-reader" data-book={p.book.id} data-format={p.book.format}>
      <div className="flex items-center gap-1 border-b px-2 py-1.5">
        <Button variant="ghost" size="sm" onClick={() => open(BOOKS_PAGE)} data-testid="book-back">
          <ChevronLeft />
          {t('books.title')}
        </Button>
        <div className="flex min-w-0 flex-1 items-baseline gap-2 px-2">
          <span className="truncate text-sm font-medium" title={title} data-testid="book-reader-title">
            {title}
          </span>
          <span className="truncate text-xs text-muted-foreground" data-testid="book-chapter-title">
            {p.subtitle}
          </span>
        </div>
        {p.toc.length > 0 && (
          <Popover open={tocOpen} onOpenChange={setTocOpen}>
            <PopoverTrigger asChild>
              <Button variant="ghost" size="sm" data-testid="book-toc">
                <List />
                {t('books.toc')}
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="max-h-[70vh] w-80 gap-0 overflow-auto p-1">
              <ul data-testid="book-toc-list">
                {p.toc.map((item, n) => (
                  <li key={n}>
                    <button
                      type="button"
                      className={cn('w-full rounded px-2 py-1.5 text-left text-sm hover:bg-muted', item.current && 'bg-muted font-medium')}
                      style={{ paddingLeft: 8 + item.depth * 14 }}
                      aria-current={item.current || undefined}
                      onClick={() => {
                        setTocOpen(false)
                        item.go()
                      }}
                      data-testid="book-toc-item"
                    >
                      {item.label}
                    </button>
                  </li>
                ))}
              </ul>
            </PopoverContent>
          </Popover>
        )}
        {actions.capturePage && (
          <Button variant={annotating ? 'secondary' : 'ghost'} size="sm" className="h-7 gap-1 px-2 text-xs" onClick={() => setAnnotating((v) => !v)} aria-pressed={annotating} title={t('books.annotateTitle')} data-testid="book-annotate">
            <Highlighter className="size-3.5" />
            {t('books.annotate')}
          </Button>
        )}
        {/* 跟筆記頁標題列同一顆：打開側邊 AI 面板的「頁面」分頁（對話屬於這本書，送出時附上正在讀的部分） */}
        <AiButton />
        <Button variant="ghost" size="icon-sm" onClick={() => p.size.onSmaller?.()} disabled={!p.size.onSmaller} aria-label={p.size.smaller} title={p.size.smaller} data-testid="book-font-smaller">
          <AArrowDown />
        </Button>
        <span className="w-10 text-center text-xs text-muted-foreground tabular-nums" data-testid="book-font-size">
          {p.size.text}
        </span>
        <Button variant="ghost" size="icon-sm" onClick={() => p.size.onLarger?.()} disabled={!p.size.onLarger} aria-label={p.size.larger} title={p.size.larger} data-testid="book-font-larger">
          <AArrowUp />
        </Button>
      </div>
      <div ref={view} className="relative min-h-0 flex-1" data-testid="book-view">
        {p.children}
        {annotating && actions.capturePage && <AnnotateLayer capture={actions.capturePage} onDone={onCapture} onCancel={() => setAnnotating(false)} canSave={!!actions.saveCapture} />}
      </div>
      {!annotating && p.overlay}
      <div className="flex items-center gap-2 border-t px-2 py-1.5">
        <Button variant="ghost" size="sm" onClick={() => p.nav.onPrev?.()} disabled={!p.nav.onPrev} data-testid="book-prev">
          <ChevronLeft />
          {p.nav.prev}
        </Button>
        <div className="flex flex-1 items-center justify-center gap-1 text-xs text-muted-foreground tabular-nums" data-testid="book-position">
          {p.position}
        </div>
        <Button variant="ghost" size="sm" onClick={() => p.nav.onNext?.()} disabled={!p.nav.onNext} data-testid="book-next">
          {p.nav.next}
          <ChevronRight />
        </Button>
      </div>
    </div>
  )
}

interface Target {
  index: number
  /** 載入後要到哪：章裡的某個位置（`#id`）或捲到多少。 */
  fragment: string | null
  fraction: number
}

function EpubReader({ book, epub }: { book: BookMeta; epub: Epub }) {
  const t = useT()
  const total = epub.spine.length
  const clampIndex = (i: number) => Math.min(total - 1, Math.max(0, Math.round(i) || 0))
  const { size, set: setSize } = useReaderFont()
  const dark = useDark()
  const frame = useRef<HTMLIFrameElement>(null)
  // 從筆記的連結進來（網址第三段是位置）就到那裡，不然回到上次讀到的地方
  const row = useNav((s) => s.row)
  const [target, setTarget] = useState<Target>(() => {
    const start = rowToPosition(row) ?? book.position
    return { index: clampIndex(start?.index ?? 0), fragment: null, fraction: start?.fraction ?? 0 }
  })
  const [chapter, setChapter] = useState<{ index: number; html: string | null; text: string } | null>(null)
  const [picked, setPicked] = useState<Picked | null>(null)
  const actions = useBookActions(book)
  /** 這一章捲到多少（顯示進度用）。 */
  const [fraction, setFraction] = useState(target.fraction)
  const index = target.index

  // 事件處理在 iframe 的文件上掛一次，要讀最新的值
  const live = useRef({ index, fraction, target, size, dark })
  live.current = { index, fraction, target, size, dark }

  const colors = () => {
    const s = getComputedStyle(document.body)
    return [s.color, s.backgroundColor, s.fontFamily] as const
  }

  // 換章：重新產生這一章的 HTML（圖片的 blob: 網址跟著這一章，換掉時收回）
  useEffect(() => {
    try {
      const built = epub.chapter(index, { css: readerCss(live.current.size, live.current.dark, ...colors()) })
      setChapter({ index, html: built.html, text: built.text })
      return () => built.release()
    } catch (e) {
      console.warn('[books] 這一章讀不出來', e)
      setChapter({ index, html: null, text: '' })
    }
  }, [epub, index])

  const scroller = () => frame.current?.contentDocument?.scrollingElement ?? null
  const readFraction = () => {
    const el = scroller()
    if (!el) return live.current.fraction
    const max = el.scrollHeight - el.clientHeight
    return max > 0 ? Math.min(1, el.scrollTop / max) : 1
  }
  const scrollToFraction = (f: number) => {
    const el = scroller()
    if (el) el.scrollTop = f * Math.max(0, el.scrollHeight - el.clientHeight)
  }
  const scrollToFragment = (id: string) => frame.current?.contentDocument?.getElementById(id)?.scrollIntoView()

  const go = useCallback(
    (to: number, where: { fragment?: string | null; fraction?: number } = {}) => {
      const next = { index: clampIndex(to), fragment: where.fragment ?? null, fraction: where.fraction ?? 0 }
      if (next.index === live.current.index) {
        // 同一章：直接捲過去
        if (next.fragment) scrollToFragment(next.fragment)
        else scrollToFraction(next.fraction)
        return
      }
      setFraction(next.fraction)
      setTarget(next)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [total],
  )

  // 開著的時候又點了筆記裡另一個位置的連結
  const firstRow = useRef(true)
  useEffect(() => {
    if (firstRow.current) return void (firstRow.current = false)
    const to = rowToPosition(row)
    if (to) go(to.index, { fraction: to.fraction })
  }, [row, go])

  // 記住讀到哪：捲動停下來半秒後寫一次，換章、離開時也寫
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const save = useCallback(() => {
    clearTimeout(saveTimer.current)
    void saveBookPosition(book.id, { index: live.current.index, fraction: live.current.fraction }, total).catch((e) => console.warn('[books] 位置沒存到', e))
  }, [book.id, total])
  useEffect(() => save, [save, index])

  // 字體大小、配色變了：直接改 iframe 裡的樣式（不重新載入），捲動位置照比例留在原地
  useEffect(() => {
    const doc = frame.current?.contentDocument
    const style = doc?.head?.querySelector<HTMLStyleElement>('style:last-of-type')
    if (!doc || !style || doc.readyState !== 'complete') return
    const keep = readFraction()
    style.textContent = readerCss(size, dark, ...colors())
    scrollToFraction(keep)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [size, dark])

  /** 左右鍵換章（不在輸入框、沒有開著的對話框時）。 */
  const onArrow = useCallback(
    (e: KeyboardEvent): boolean => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return false
      const el = e.target as HTMLElement | null
      if (el?.closest?.('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], [role="listbox"]')) return false
      go(live.current.index + (e.key === 'ArrowRight' ? 1 : -1))
      return true
    },
    [go],
  )
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (onArrow(e)) e.preventDefault()
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [onArrow])

  const onLoad = () => {
    const doc = frame.current?.contentDocument
    const win = frame.current?.contentWindow
    if (!doc || !win || !chapter || chapter.index !== live.current.index) return
    const { target: to } = live.current
    if (to.fragment) scrollToFragment(to.fragment)
    else scrollToFraction(to.fraction)
    const now = readFraction()
    live.current.fraction = now
    setFraction(now)

    let raf = 0
    win.addEventListener(
      'scroll',
      () => {
        cancelAnimationFrame(raf)
        raf = requestAnimationFrame(() => {
          const f = readFraction()
          live.current.fraction = f
          setFraction(f)
          clearTimeout(saveTimer.current)
          saveTimer.current = setTimeout(save, 500)
        })
      },
      { passive: true },
    )
    // 選取文字：放開滑鼠（或用鍵盤選完）後在旁邊顯示「問 AI」「摘錄」
    const pick = () => {
      const sel = win.getSelection()
      const text = sel && !sel.isCollapsed ? tidySelection(sel.toString()) : ''
      const box = frame.current?.getBoundingClientRect()
      const el = scroller()
      if (!sel || !text || !box || !el) return setPicked(null)
      const r = sel.getRangeAt(0).getBoundingClientRect()
      const max = el.scrollHeight - el.clientHeight
      setPicked({
        text,
        x: box.left + r.left + r.width / 2,
        top: box.top + Math.max(0, r.top),
        bottom: box.top + Math.min(box.height, r.bottom),
        // 連回來時把選取的地方放在畫面上面一點
        position: { index: live.current.index, fraction: max > 0 ? Math.min(1, Math.max(0, (el.scrollTop + r.top - 32) / max)) : 0 },
        label: labelRef.current,
      })
    }
    doc.addEventListener('mouseup', () => setTimeout(pick))
    doc.addEventListener('keyup', (e) => e.shiftKey && pick())
    doc.addEventListener('mousedown', () => setPicked(null))
    win.addEventListener('scroll', () => setPicked(null), { passive: true })
    doc.addEventListener('click', (e) => {
      const a = (e.target as Element | null)?.closest?.('a[href]')
      if (!a) return
      // 框架本身不能導覽到別的地方：書裡的連結換章，外部連結交給系統瀏覽器
      e.preventDefault()
      const href = a.getAttribute('href') ?? ''
      if (/^https?:\/\//i.test(href)) {
        window.open(href, '_blank', 'noopener')
        return
      }
      const to = resolveEpubPath(epub.spine[live.current.index]!, href)
      const i = to ? epub.spine.indexOf(to.path) : -1
      if (to && i >= 0) go(i, { fragment: to.fragment })
    })
    doc.addEventListener('keydown', (e) => {
      if (onArrow(e)) return e.preventDefault()
      // 焦點在 iframe 裡時 App 的快捷鍵（Ctrl+K、Ctrl+P…）收不到按鍵：轉一份給外面
      const copy = new KeyboardEvent('keydown', { key: e.key, code: e.code, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey, altKey: e.altKey, repeat: e.repeat, bubbles: true, cancelable: true })
      if (!document.body.dispatchEvent(copy)) e.preventDefault()
    })
    // 打開就能用方向鍵、空白鍵捲動（有對話框開著時不搶焦點）
    if (!document.querySelector('[role="dialog"]')) win.focus()
    frame.current?.setAttribute('data-ready', String(chapter.index))
  }

  // 目錄裡現在這一章是哪一項（一章有好幾項時取第一項），沒有目錄就列出每一節
  const toc = useMemo(
    () => (epub.toc.length > 0 ? epub.toc.map((i) => ({ ...i, index: epub.spine.indexOf(i.path) })) : epub.spine.map((path, i) => ({ label: t('books.section', { n: i + 1 }), path, fragment: null, depth: 0, index: i }))),
    [epub, t],
  )
  const currentItem = toc.find((i) => i.index === index) ?? toc.findLast((i) => i.index < index)
  const title = bookTitle(book)
  const progress = bookProgress({ index, fraction }, total)
  const chapterLabel = currentItem?.label ?? t('books.section', { n: index + 1 })
  const labelRef = useRef(chapterLabel)
  labelRef.current = chapterLabel
  const labelOf = (i: number) => (toc.find((x) => x.index === i) ?? toc.findLast((x) => x.index >= 0 && x.index < i))?.label ?? t('books.section', { n: i + 1 })
  useRegisterReader(
    book,
    async () => {
      const text = chapter?.index === index ? chapter.text : ''
      return { label: chapterLabel, text, noTextHere: !text.trim() }
    },
    {
      unit: 'chapter',
      where: () => ({ index: live.current.index, total, label: labelOf(live.current.index) }),
      go: async (to) => {
        const i = clampIndex(to)
        go(i)
        let text = ''
        try {
          // 只要文字：產生出來的圖片網址馬上收回
          const built = epub.chapter(i)
          text = built.text
          built.release()
        } catch (e) {
          console.warn('[books] 這一章讀不出來', e)
        }
        return { location: { index: i, total, label: labelOf(i) }, text }
      },
      toc: () => toc.filter((x) => x.index >= 0).map((x) => ({ label: x.label, index: x.index })),
    },
  )
  /** 畫面上這一塊（視窗座標）裡的文字，和它在這一章的哪裡。 */
  const locate = (rect: DOMRect) => {
    const doc = frame.current?.contentDocument
    const box = frame.current?.getBoundingClientRect()
    const el = scroller()
    if (!doc || !box || !el) return { text: '', position: { index, fraction: 0 }, label: chapterLabel }
    const text = tidySelection(textInRect(doc, { left: rect.left - box.left, top: rect.top - box.top, right: rect.right - box.left, bottom: rect.bottom - box.top }, MAX_CAPTURE_TEXT))
    const max = el.scrollHeight - el.clientHeight
    return { text, position: { index, fraction: max > 0 ? Math.min(1, Math.max(0, (el.scrollTop + rect.top - box.top - 32) / max)) : 0 }, label: chapterLabel }
  }
  useEffect(() => setPicked(null), [index])

  return (
    <ReaderChrome
      book={book}
      overlay={picked && <SelectionBar picked={picked} onAsk={() => (actions.ask(picked.text), setPicked(null))} onExcerpt={actions.excerpt && (() => (void actions.excerpt!(picked), setPicked(null)))} onCards={actions.cards && (() => (actions.cards!(picked), setPicked(null)))} />}
      locate={locate}
      subtitle={currentItem?.label ?? ''}
      toc={toc.map((item) => ({ label: item.label, depth: item.depth, current: item === currentItem, go: () => go(item.index, { fragment: item.fragment }) }))}
      size={{
        text: `${size}%`,
        smaller: t('books.smaller'),
        larger: t('books.larger'),
        onSmaller: size > FONT_MIN ? () => setSize(size - FONT_STEP) : null,
        onLarger: size < FONT_MAX ? () => setSize(size + FONT_STEP) : null,
      }}
      nav={{ prev: t('books.prev'), next: t('books.next'), onPrev: index > 0 ? () => go(index - 1) : null, onNext: index < total - 1 ? () => go(index + 1) : null }}
      position={t('books.position', { n: index + 1, total, percent: percent(progress) })}
    >
      {chapter?.index === index && chapter.html === null ? (
        <p className="p-8 text-sm text-muted-foreground" data-testid="book-chapter-error">
          {t('books.chapterFailed')}
        </p>
      ) : (
        chapter?.index === index && (
          <iframe
            // 換章就換一個新的框架：舊的文件和上面掛的事件一起丟掉
            key={index}
            ref={frame}
            title={title}
            sandbox="allow-same-origin"
            srcDoc={chapter.html ?? ''}
            onLoad={onLoad}
            className="size-full border-0"
            data-testid="book-frame"
          />
        )
      )}
    </ReaderChrome>
  )
}

// ── PDF ──

const PAGE_GAP = 12
const PAGE_PADDING = 16
/** 縮放 100% 時頁面最寬多少（再寬的視窗也不會把字放得太大；想更大就調縮放）。 */
const PAGE_MAX_WIDTH = 900
/** 畫面外前後各多畫幾頁（捲動時不會看到空白頁）。 */
const OVERSCAN = 1

interface PageSize {
  width: number
  height: number
}

/** 一頁：進到畫面附近才畫，離開就取消、丟掉。 */
function PdfPage({ pdf, page, scale, top, width, height }: { pdf: Pdf; page: number; scale: number; top: number; width: number; height: number }) {
  const host = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = host.current
    if (!el) return
    const r = pdf.render(page, el, scale)
    r.done.then(
      () => el.setAttribute('data-rendered', String(scale)),
      (e) => console.warn('[books] 這一頁畫不出來', page + 1, e),
    )
    return () => {
      r.cancel()
      el.removeAttribute('data-rendered')
    }
  }, [pdf, page, scale])
  return (
    <div className="absolute left-1/2 -translate-x-1/2 bg-white shadow-sm" style={{ top, width, height }} data-testid="pdf-page" data-page={page + 1}>
      <div ref={host} className="size-full" />
    </div>
  )
}

function PdfReader({ book, pdf }: { book: BookMeta; pdf: Pdf }) {
  const t = useT()
  const total = pdf.pages
  const clampPage = (i: number) => Math.min(total - 1, Math.max(0, Math.round(i) || 0))
  const { zoom, set: setZoom } = useReaderZoom()
  const scroller = useRef<HTMLDivElement>(null)
  const [viewport, setViewport] = useState({ width: 0, height: 0 })
  const [sizes, setSizes] = useState<PageSize[] | null>(null)
  const [toc, setToc] = useState<PdfTocItem[]>([])
  const [scrollTop, setScrollTop] = useState(0)
  /** 版面算好後要捲到哪（一開始是上次讀到的地方；縮放、視窗大小變了之後留在同一頁的同一個比例）。 */
  const row = useNav((s) => s.row)
  const pending = useRef<{ index: number; fraction: number } | null>(null)
  const started = useRef(false)
  if (!started.current) {
    started.current = true
    // 從筆記的連結進來（網址第三段是位置）就到那裡，不然回到上次讀到的地方
    const start = rowToPosition(row) ?? book.position
    pending.current = { index: clampPage(start?.index ?? 0), fraction: start?.fraction ?? 0 }
  }
  const [picked, setPicked] = useState<Picked | null>(null)
  const actions = useBookActions(book)

  // 每一頁的大小：先全部當成跟第一頁一樣（馬上有版面），再在背景讀完整本，有不一樣的才更新
  useEffect(() => {
    let alive = true
    void (async () => {
      const first = await pdf.size(0)
      if (!alive) return
      setSizes(Array.from({ length: total }, () => first))
      const all: PageSize[] = [first]
      let differs = false
      for (let i = 1; i < total && alive; i++) {
        const s = await pdf.size(i)
        all.push(s)
        if (s.width !== first.width || s.height !== first.height) differs = true
      }
      if (alive && differs) {
        pending.current ??= live.current.position
        setSizes(all)
      }
    })().catch((e) => console.warn('[books] 讀不到頁面大小', e))
    void pdf.toc().then((items) => alive && setToc(items))
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdf, total])

  const squeezed = useRef(false)
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const measure = () => {
      pending.current ??= live.current.position
      // 被擠到幾乎沒有寬度（視窗小、AI 面板打開）：版面先不動，不然算不出位置，回來時會跑到第 1 頁
      squeezed.current = el.clientWidth < MIN_VIEW_WIDTH
      if (!squeezed.current) setViewport({ width: el.clientWidth, height: el.clientHeight })
    }
    measure()
    const o = new ResizeObserver(measure)
    o.observe(el)
    return () => o.disconnect()
  }, [])

  // 版面：100% 是「頁面跟閱讀區一樣寬」（最寬 PAGE_MAX_WIDTH），以最寬的那一頁為準
  const layout = useMemo(() => {
    if (!sizes || viewport.width === 0) return null
    const widest = Math.max(...sizes.map((s) => s.width))
    const scale = (Math.min(viewport.width - PAGE_PADDING * 2, PAGE_MAX_WIDTH) / widest) * (zoom / 100)
    const tops: number[] = []
    let y = PAGE_PADDING
    for (const s of sizes) {
      tops.push(y)
      y += Math.round(s.height * scale) + PAGE_GAP
    }
    return { scale, tops, height: y - PAGE_GAP + PAGE_PADDING, width: Math.round(widest * scale) + PAGE_PADDING * 2 }
  }, [sizes, viewport.width, zoom])

  const pageHeight = (i: number) => Math.round((sizes?.[i]?.height ?? 0) * (layout?.scale ?? 0))
  /** 畫面最上面是第幾頁、那一頁的哪裡。 */
  const positionAt = (y: number) => {
    if (!layout) return { index: 0, fraction: 0 }
    let lo = 0
    let hi = total - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (layout.tops[mid]! <= y) lo = mid
      else hi = mid - 1
    }
    const h = pageHeight(lo)
    return { index: lo, fraction: h > 0 ? Math.min(1, Math.max(0, (y - layout.tops[lo]!) / (h + PAGE_GAP))) : 0 }
  }
  const position = positionAt(scrollTop)
  const live = useRef({ position })
  live.current = { position }

  // 版面變了（第一次算好、縮放、視窗大小）：捲到該在的地方
  useLayoutEffect(() => {
    const el = scroller.current
    const to = pending.current
    if (!el || !layout || !to) return
    pending.current = null
    el.scrollTop = layout.tops[to.index]! + to.fraction * (pageHeight(to.index) + PAGE_GAP)
    setScrollTop(el.scrollTop)
    el.setAttribute('data-ready', 'true')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout, viewport])

  const go = useCallback(
    (page: number) => {
      const el = scroller.current
      if (el && layout) el.scrollTop = layout.tops[clampPage(page)]!
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [layout, total],
  )

  // 開著的時候又點了筆記裡另一個位置的連結
  const firstRow = useRef(true)
  useEffect(() => {
    if (firstRow.current) return void (firstRow.current = false)
    const to = rowToPosition(row)
    const el = scroller.current
    if (to && el && layout) el.scrollTop = layout.tops[clampPage(to.index)]! + to.fraction * (pageHeight(clampPage(to.index)) + PAGE_GAP)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [row])

  // 交給 AI 的部分：這一頁、前一頁和後兩頁
  useRegisterReader(book, async () => {
    const at = live.current.position.index
    const from = Math.max(0, at - 1)
    const to = Math.min(total - 1, at + 2)
    const parts: string[] = []
    let noTextHere = false
    for (let i = from; i <= to; i++) {
      const text = (await pdf.text(i).catch(() => '')).trim()
      if (i === at) noTextHere = !text
      if (text) parts.push(`[Page ${i + 1}${i === at ? ' (the page the user is on)' : ''}]\n${text}`)
      // 前後幾頁有字、這一頁沒有（掃描頁、整頁是圖）：告訴模型這一頁要看圖
      else if (i === at) parts.push(`[Page ${i + 1} (the page the user is on)]\n${NO_PAGE_TEXT}`)
    }
    const text = parts.length === 1 && noTextHere ? '' : parts.join('\n\n')
    return { label: from === to ? t('books.pageLabel', { n: at + 1 }) : t('books.pagesLabel', { from: from + 1, to: to + 1 }), text, noTextHere }
  }, {
    unit: 'page',
    where: () => ({ index: live.current.position.index, total, label: t('books.pageLabel', { n: live.current.position.index + 1 }) }),
    go: async (to) => {
      const i = clampPage(to)
      go(i)
      // 捲動的事件晚一點才到：先把位置記成翻過去的那一頁，接著再翻（下一頁）才會從這裡算
      live.current = { position: { index: i, fraction: 0 } }
      const text = (await pdf.text(i).catch(() => '')).trim()
      return { location: { index: i, total, label: t('books.pageLabel', { n: i + 1 }) }, text }
    },
    toc: () => toc.map((x) => ({ label: x.label, index: x.page })),
  })

  /** 畫面上這一塊（視窗座標）裡的文字，和它在第幾頁的哪裡。 */
  const locate = (rect: DOMRect) => {
    const el = scroller.current
    const at = el ? positionAt(el.scrollTop + rect.top - el.getBoundingClientRect().top) : live.current.position
    const lines: string[] = []
    let last = Number.NaN
    for (const span of el?.querySelectorAll<HTMLElement>('.textLayer span') ?? []) {
      const b = span.getBoundingClientRect()
      const [cx, cy] = [b.left + b.width / 2, b.top + b.height / 2]
      if (!span.textContent?.trim() || cy < rect.top || cy > rect.bottom || cx < rect.left || cx > rect.right) continue
      // 同一行的接在一起
      if (Math.abs(cy - last) < b.height / 2 && lines.length) lines[lines.length - 1] += span.textContent
      else lines.push(span.textContent)
      last = cy
    }
    return { text: tidySelection(lines.join('\n')).slice(0, MAX_CAPTURE_TEXT), position: at, label: t('books.pageLabel', { n: at.index + 1 }) }
  }

  /** 選取文字：放開滑鼠後在旁邊顯示「問 AI」「摘錄」。 */
  const pick = () => {
    const sel = getSelection()
    const el = scroller.current
    const anchor = sel?.anchorNode instanceof Element ? sel.anchorNode : sel?.anchorNode?.parentElement
    const text = sel && !sel.isCollapsed ? tidySelection(sel.toString()) : ''
    const pageEl = anchor?.closest<HTMLElement>('[data-testid="pdf-page"]')
    if (!sel || !el || !text || !pageEl || !el.contains(pageEl)) return setPicked(null)
    const r = sel.getRangeAt(0).getBoundingClientRect()
    const box = el.getBoundingClientRect()
    const pageBox = pageEl.getBoundingClientRect()
    const n = Number(pageEl.dataset.page)
    setPicked({
      text,
      x: r.left + r.width / 2,
      top: Math.max(box.top, r.top),
      bottom: Math.min(box.bottom, r.bottom),
      position: { index: n - 1, fraction: Math.min(1, Math.max(0, (r.top - pageBox.top - 32) / (pageBox.height + PAGE_GAP))) },
      label: t('books.pageLabel', { n }),
    })
  }

  // 記住讀到哪：捲動停下來半秒後寫一次，離開時也寫
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const save = useCallback(() => {
    clearTimeout(saveTimer.current)
    void saveBookPosition(book.id, live.current.position, total).catch((e) => console.warn('[books] 位置沒存到', e))
  }, [book.id, total])
  useEffect(() => save, [save])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return
      if ((e.target as HTMLElement | null)?.closest?.('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], [role="listbox"]')) return
      e.preventDefault()
      go(live.current.position.index + (e.key === 'ArrowRight' ? 1 : -1))
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [go])

  // 打開就能用方向鍵、空白鍵捲動
  useEffect(() => {
    if (layout && !document.querySelector('[role="dialog"]') && document.activeElement === document.body) scroller.current?.focus({ preventScroll: true })
  }, [layout !== null]) // eslint-disable-line react-hooks/exhaustive-deps

  // 只放畫面上（和前後各 OVERSCAN 頁）的頁面
  const visible = useMemo(() => {
    if (!layout) return []
    const first = Math.max(0, positionAt(scrollTop).index - OVERSCAN)
    const last = Math.min(total - 1, positionAt(scrollTop + viewport.height).index + OVERSCAN)
    return Array.from({ length: last - first + 1 }, (_v, i) => first + i)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout, scrollTop, viewport.height, total])

  const index = position.index
  const tocEntries = toc.map((item, n) => ({ ...item, current: item.page <= index && (toc[n + 1]?.page ?? Infinity) > index }))
  // 同一頁有好幾項時只標第一項
  const currentAt = tocEntries.findIndex((i) => i.current)
  const progress = bookProgress(position, total)
  const [jump, setJump] = useState<string | null>(null)

  return (
    <ReaderChrome
      book={book}
      overlay={picked && <SelectionBar picked={picked} onAsk={() => (actions.ask(picked.text), setPicked(null))} onExcerpt={actions.excerpt && (() => (void actions.excerpt!(picked), setPicked(null)))} onCards={actions.cards && (() => (actions.cards!(picked), setPicked(null)))} />}
      locate={locate}
      subtitle={tocEntries[currentAt]?.label ?? ''}
      toc={tocEntries.map((item, n) => ({ label: item.label, depth: item.depth, current: n === currentAt, go: () => go(item.page) }))}
      size={{
        text: `${zoom}%`,
        smaller: t('books.zoomOut'),
        larger: t('books.zoomIn'),
        onSmaller: zoom > ZOOM_MIN ? () => setZoomKeeping(zoom - ZOOM_STEP) : null,
        onLarger: zoom < ZOOM_MAX ? () => setZoomKeeping(zoom + ZOOM_STEP) : null,
      }}
      nav={{ prev: t('books.prevPage'), next: t('books.nextPage'), onPrev: index > 0 ? () => go(index - 1) : null, onNext: index < total - 1 ? () => go(index + 1) : null }}
      position={
        <>
          {t('books.pageBefore')}
          <input
            className="w-12 rounded border bg-background px-1 py-0.5 text-center text-xs text-foreground"
            inputMode="numeric"
            aria-label={t('books.pageJump')}
            value={jump ?? String(index + 1)}
            onChange={(e) => setJump(e.target.value.replace(/\D/g, ''))}
            onFocus={(e) => e.target.select()}
            onBlur={() => setJump(null)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                if (jump) go(Number(jump) - 1)
                setJump(null)
                e.currentTarget.blur()
              } else if (e.key === 'Escape') {
                setJump(null)
                e.currentTarget.blur()
              }
            }}
            data-testid="pdf-page-input"
          />
          {t('books.pageAfter', { total, percent: percent(progress) })}
        </>
      }
    >
      <style>{PDF_LAYER_CSS}</style>
      <div
        ref={scroller}
        tabIndex={0}
        className="size-full overflow-auto bg-muted/60 outline-none"
        onMouseUp={() => setTimeout(pick)}
        onKeyUp={(e) => e.shiftKey && pick()}
        onMouseDown={() => setPicked(null)}
        onScroll={(e) => {
          setPicked(null)
          if (squeezed.current) return
          setScrollTop(e.currentTarget.scrollTop)
          clearTimeout(saveTimer.current)
          saveTimer.current = setTimeout(save, 500)
        }}
        data-testid="pdf-scroller"
      >
        {layout && (
          <div className="relative mx-auto" style={{ height: layout.height, width: layout.width, minWidth: '100%' }}>
            {visible.map((i) => (
              <PdfPage key={i} pdf={pdf} page={i} scale={layout.scale} top={layout.tops[i]!} width={Math.round((sizes?.[i]?.width ?? 0) * layout.scale)} height={pageHeight(i)} />
            ))}
          </div>
        )}
      </div>
    </ReaderChrome>
  )

  /** 改縮放：留在同一頁的同一個比例。 */
  function setZoomKeeping(next: number) {
    pending.current = live.current.position
    setZoom(next)
  }
}
