// 尋找視窗（Ctrl+Shift+F）：打字就列出結果，Enter 打開。要 AI 讀過再回答，轉到「尋找與問答」頁。
import { useT } from '@share-doc/i18n'
import { Dialog, DialogContent, DialogTitle } from '@share-doc/ui-kit/components/dialog'
import { MessageCircleQuestionMark, Search } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { openFind } from '../find'
import { matchShortcut, shortcutText } from '../shortcuts'
import { useNav } from '../stores'
import { HitRow, useOpenHit, useSearchHits } from './SearchHits'

export function SearchDialog() {
  const t = useT()
  const { searchOpen, setSearchOpen } = useNav()
  const [query, setQuery] = useState('')
  const latestQuery = useRef(query)
  latestQuery.current = query
  const [active, setActive] = useState(0)
  const { hits } = useSearchHits(query, searchOpen)
  const openHit = useOpenHit()

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!matchShortcut(e, 'search')) return
      e.preventDefault()
      // 連按：第一次打開尋找視窗，開著時再按一次轉到「尋找與問答」頁（帶著打的字）
      if (useNav.getState().searchOpen) openFind(latestQuery.current)
      else setSearchOpen(true)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [setSearchOpen])

  // 從快速切換帶過來的關鍵字
  const seed = useNav((s) => s.searchSeed)
  useEffect(() => {
    if (searchOpen && seed !== null) {
      setQuery(seed)
      useNav.setState({ searchSeed: null })
    }
  }, [searchOpen, seed])

  // 結果換了：回到第一筆
  useEffect(() => setActive(0), [hits])

  const go = (i: number) => {
    const h = hits[i]
    if (!h) return
    openHit(h)
    setSearchOpen(false)
  }

  return (
    <Dialog open={searchOpen} onOpenChange={setSearchOpen}>
      <DialogContent
        className="top-[15%] translate-y-0 gap-0 p-0 sm:max-w-2xl"
        showCloseButton={false}
        data-testid="search-dialog"
        onCloseAutoFocus={(e) => e.preventDefault()}
      >
        <DialogTitle className="sr-only">{t('search.title')}</DialogTitle>
        <div className="flex items-center gap-2 border-b px-3">
          <Search className="size-4 text-muted-foreground" />
          <input
            autoFocus
            className="h-11 flex-1 bg-transparent text-sm outline-none"
            placeholder={t('search.placeholder')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                setActive((a) => Math.min(a + 1, hits.length - 1))
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                setActive((a) => Math.max(a - 1, 0))
              } else if (e.key === 'Enter') {
                go(active)
              }
            }}
            data-testid="search-input"
          />
        </div>
        <div className="max-h-[60vh] overflow-auto p-1" role="listbox">
          {!query.trim() ? (
            <p className="p-4 text-sm text-muted-foreground">{t('search.hint')}</p>
          ) : hits.length === 0 ? (
            <p className="p-4 text-sm text-muted-foreground">{t('search.empty')}</p>
          ) : (
            hits.map((h, i) => <HitRow key={h.id} hit={h} active={i === active} onHover={() => setActive(i)} onOpen={() => go(i)} />)
          )}
        </div>
        <button
          className="flex w-full items-center gap-2 border-t px-3 py-2 text-left text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
          onClick={() => openFind(query)}
          data-testid="search-open-find"
        >
          <MessageCircleQuestionMark className="size-3.5" />
          <span className="flex-1">{t('search.openFind')}</span>
          <kbd className="font-sans">{shortcutText('search')}</kbd>
        </button>
      </DialogContent>
    </Dialog>
  )
}
