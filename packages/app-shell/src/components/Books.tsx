// 書架和電子書閱讀器（只有桌面版）。書存在這台裝置，見 ../books.ts；EPUB 的解析和章節的 HTML 見 @share-doc/media/epub。
//
// 閱讀器：一次顯示一章，放在不能跑腳本的沙盒 iframe（`sandbox="allow-same-origin"`）裡捲動閱讀。
// 同源所以外面可以讀它的 DOM：記住捲到哪、攔下連結（書裡的連結換章、外部連結交給系統瀏覽器）、把按鍵轉給 App 的快捷鍵。
import { useT } from '@share-doc/i18n'
import { resolveEpubPath, type Epub } from '@share-doc/media/epub'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@share-doc/ui-kit/components/alert-dialog'
import { Button } from '@share-doc/ui-kit/components/button'
import { Popover, PopoverContent, PopoverTrigger } from '@share-doc/ui-kit/components/popover'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { AArrowDown, AArrowUp, BookOpen, ChevronLeft, ChevronRight, LibraryBig, List, Plus, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  addBook, bookPage, bookProgress, bookTitle, BOOKS_PAGE, FONT_MAX, FONT_MIN, FONT_STEP, getBook, getBookFile, markBookOpened, removeBook, saveBookPosition,
  useBooks, useReaderFont, type BookMeta,
} from '../books'
import { useNav } from '../stores'

const ACCEPT = '.epub,application/epub+zip'
const percent = (n: number) => Math.round(n * 100)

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
      <div className="mx-auto flex max-w-[980px] flex-col gap-6 px-8 py-8">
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

type Loaded = { book: BookMeta; epub: Epub }

/** 某一本書的閱讀頁。 */
export function BookReader({ id }: { id: string }) {
  const t = useT()
  const open = useNav((s) => s.open)
  const [state, setState] = useState<Loaded | 'loading' | 'missing' | 'error'>('loading')
  useEffect(() => {
    let alive = true
    setState('loading')
    void (async () => {
      const [book, file] = await Promise.all([getBook(id), getBookFile(id)])
      if (!book || !file) return 'missing' as const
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
  return <EpubReader key={id} book={state.book} epub={state.epub} />
}

interface Target {
  index: number
  /** 載入後要到哪：章裡的某個位置（`#id`）或捲到多少。 */
  fragment: string | null
  fraction: number
}

function EpubReader({ book, epub }: Loaded) {
  const t = useT()
  const open = useNav((s) => s.open)
  const total = epub.spine.length
  const clampIndex = (i: number) => Math.min(total - 1, Math.max(0, Math.round(i) || 0))
  const { size, set: setSize } = useReaderFont()
  const dark = useDark()
  const frame = useRef<HTMLIFrameElement>(null)
  const [target, setTarget] = useState<Target>(() => ({ index: clampIndex(book.position?.index ?? 0), fragment: null, fraction: book.position?.fraction ?? 0 }))
  const [chapter, setChapter] = useState<{ index: number; html: string | null } | null>(null)
  /** 這一章捲到多少（顯示進度用）。 */
  const [fraction, setFraction] = useState(target.fraction)
  const [tocOpen, setTocOpen] = useState(false)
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
      setChapter({ index, html: built.html })
      return () => built.release()
    } catch (e) {
      console.warn('[books] 這一章讀不出來', e)
      setChapter({ index, html: null })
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

  return (
    <div className="flex h-full flex-col" data-region="book-reader" data-testid="book-reader" data-book={book.id}>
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
            {currentItem?.label ?? ''}
          </span>
        </div>
        <Popover open={tocOpen} onOpenChange={setTocOpen}>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="sm" data-testid="book-toc">
              <List />
              {t('books.toc')}
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="max-h-[70vh] w-80 gap-0 overflow-auto p-1">
            <ul data-testid="book-toc-list">
              {toc.map((item, n) => (
                <li key={n}>
                  <button
                    type="button"
                    className={cn('w-full rounded px-2 py-1.5 text-left text-sm hover:bg-muted', item === currentItem && 'bg-muted font-medium')}
                    style={{ paddingLeft: 8 + item.depth * 14 }}
                    aria-current={item === currentItem || undefined}
                    onClick={() => {
                      setTocOpen(false)
                      go(item.index, { fragment: item.fragment })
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
        <Button variant="ghost" size="icon-sm" onClick={() => setSize(size - FONT_STEP)} disabled={size <= FONT_MIN} aria-label={t('books.smaller')} title={t('books.smaller')} data-testid="book-font-smaller">
          <AArrowDown />
        </Button>
        <span className="w-10 text-center text-xs text-muted-foreground tabular-nums" data-testid="book-font-size">
          {size}%
        </span>
        <Button variant="ghost" size="icon-sm" onClick={() => setSize(size + FONT_STEP)} disabled={size >= FONT_MAX} aria-label={t('books.larger')} title={t('books.larger')} data-testid="book-font-larger">
          <AArrowUp />
        </Button>
      </div>
      <div className="min-h-0 flex-1">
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
      </div>
      <div className="flex items-center gap-2 border-t px-2 py-1.5">
        <Button variant="ghost" size="sm" onClick={() => go(index - 1)} disabled={index <= 0} data-testid="book-prev">
          <ChevronLeft />
          {t('books.prev')}
        </Button>
        <div className="flex-1 text-center text-xs text-muted-foreground tabular-nums" data-testid="book-position">
          {t('books.position', { n: index + 1, total, percent: percent(progress) })}
        </div>
        <Button variant="ghost" size="sm" onClick={() => go(index + 1)} disabled={index >= total - 1} data-testid="book-next">
          {t('books.next')}
          <ChevronRight />
        </Button>
      </div>
    </div>
  )
}
