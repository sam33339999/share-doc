// 在這一頁裡尋找（Ctrl+F／⌘F）：頁面頂端的一列。邏輯在 page-find.ts。
import { useT } from '@share-doc/i18n'
import { Button } from '@share-doc/ui-kit/components/button'
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useCommand } from '../commands'
import { openPageFind, PageFinder, usePageFind, type PageFindState } from '../page-find'
import { formatKey, isMac, matchShortcut } from '../shortcuts'

/** 要找的範圍：主畫面上的頁面（不含手機版面頂端的按鈕列、尋找列自己）。 */
export const FIND_SCOPE = 'data-find-scope'

export function PageFindBar() {
  const t = useT()
  const open = usePageFind((s) => s.open)
  const query = usePageFind((s) => s.query)
  const focus = usePageFind((s) => s.focus)
  const [state, setState] = useState<PageFindState>({ count: 0, index: -1 })
  const finder = useRef<PageFinder | null>(null)
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || !matchShortcut(e, 'findInPage')) return
      // macOS 的 Ctrl+F 是「游標往右一個字」，只有 ⌘F 才是尋找
      if (isMac() && !e.metaKey) return
      // 對話框開著（設定、指令面板、資料列彈窗…）：尋找列在對話框後面，點不到也打不了字
      if (document.querySelector('[role="dialog"][data-state="open"]')) return
      // 已經在尋找列裡再按一次：不攔，Web 版交給瀏覽器自己的尋找（找側欄、面板這些不在頁面裡的字）
      if (document.activeElement === input.current) return
      e.preventDefault()
      openPageFind()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  useCommand('findInPage', openPageFind)

  useEffect(() => {
    if (!open) return
    const scope = document.querySelector<HTMLElement>(`[${FIND_SCOPE}]`)
    if (!scope) return
    const f = new PageFinder(scope, setState, usePageFind.getState().query)
    finder.current = f
    return () => {
      finder.current = null
      f.destroy()
      setState({ count: 0, index: -1 })
    }
  }, [open])
  useEffect(() => finder.current?.setQuery(query), [query])

  useEffect(() => {
    if (!open) return
    input.current?.focus()
    input.current?.select()
  }, [open, focus])

  if (!open) return null

  const close = () => {
    finder.current?.focusPrimary()
    usePageFind.setState({ open: false })
  }
  const status = !query ? '' : state.count === 0 ? t('pageFind.none') : state.index >= 0 ? `${state.index + 1} / ${state.count}` : String(state.count)
  const disabled = state.count === 0
  return (
    <div className="flex shrink-0 items-center justify-end gap-1 border-b bg-background px-3 py-1 max-md:px-2" role="search" data-region="find-bar" data-testid="page-find">
      <Search className="size-4 shrink-0 text-muted-foreground" />
      <input
        ref={input}
        value={query}
        onChange={(e) => usePageFind.setState({ query: e.target.value })}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Enter') {
            e.preventDefault()
            if (e.shiftKey) finder.current?.prev()
            else finder.current?.next()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            close()
          }
        }}
        placeholder={t('pageFind.placeholder')}
        aria-label={t('pageFind.placeholder')}
        spellCheck={false}
        autoComplete="off"
        enterKeyHint="search"
        className="h-7 w-64 min-w-0 rounded-md border bg-transparent px-2 text-sm outline-none focus:border-ring max-md:h-9 max-md:w-auto max-md:flex-1"
        data-testid="page-find-input"
      />
      <span className="min-w-14 shrink-0 text-center text-xs text-muted-foreground tabular-nums" aria-live="polite" data-testid="page-find-count">
        {status}
      </span>
      <Button variant="ghost" size="icon-sm" disabled={disabled} onClick={() => finder.current?.prev()} aria-label={t('pageFind.prev')} title={`${t('pageFind.prev')}（${formatKey('Shift-Enter')}）`} data-testid="page-find-prev">
        <ChevronUp />
      </Button>
      <Button variant="ghost" size="icon-sm" disabled={disabled} onClick={() => finder.current?.next()} aria-label={t('pageFind.next')} title={`${t('pageFind.next')}（${formatKey('Enter')}）`} data-testid="page-find-next">
        <ChevronDown />
      </Button>
      <Button variant="ghost" size="icon-sm" onClick={close} aria-label={t('pageFind.close')} title={`${t('pageFind.close')}（Esc）`} data-testid="page-find-close">
        <X />
      </Button>
    </div>
  )
}
