import type { SearchHit } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { Dialog, DialogContent, DialogTitle } from '@share-doc/ui-kit/components/dialog'
import { Database, FileCode, FileText, Rows3, Search } from 'lucide-react'
import { Fragment, useEffect, useRef, useState } from 'react'
import { useHost } from '../host-context'
import { matchShortcut } from '../shortcuts'
import { useNav } from '../stores'

/** 把查詢詞在文字裡標出來（不分大小寫）。 */
function Highlight({ text, terms }: { text: string; terms: string[] }) {
  const words = terms.filter(Boolean).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  if (!words.length) return <>{text}</>
  const parts = text.split(new RegExp(`(${words.join('|')})`, 'gi'))
  return (
    <>
      {parts.map((p, i) =>
        i % 2 === 1 ? (
          <mark key={i} className="rounded-sm bg-yellow-200 px-0.5 text-inherit dark:bg-yellow-700/60">
            {p}
          </mark>
        ) : (
          <Fragment key={i}>{p}</Fragment>
        ),
      )}
    </>
  )
}

export function SearchDialog() {
  const t = useT()
  const { host, registry } = useHost()
  const { searchOpen, setSearchOpen, open, openRow } = useNav()
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[]>([])
  const [active, setActive] = useState(0)
  const seq = useRef(0)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (matchShortcut(e, 'search')) {
        e.preventDefault()
        setSearchOpen(true)
      }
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

  useEffect(() => {
    if (!searchOpen) return
    const my = ++seq.current
    if (!query.trim()) {
      setHits([])
      return
    }
    const timer = setTimeout(async () => {
      await registry.flush() // 先把剛打的字送到 Rust，搜尋結果才會是最新的
      const r = await host.search(query, 50)
      if (my === seq.current) {
        setHits(r)
        setActive(0)
      }
    }, 120)
    return () => clearTimeout(timer)
  }, [query, searchOpen, host, registry])

  const go = (h: SearchHit) => {
    if (h.kind === 'row' && h.dbId) openRow(h.dbId, h.id)
    else open(h.id)
    setSearchOpen(false)
  }
  const terms = query.trim().split(/\s+/)
  const Icon = (k: SearchHit['kind']) => (k === 'database' ? Database : k === 'row' ? Rows3 : k === 'html' ? FileCode : FileText)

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
              } else if (e.key === 'Enter' && hits[active]) {
                go(hits[active]!)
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
            hits.map((h, i) => {
              const I = Icon(h.kind)
              return (
                <button
                  key={h.id}
                  role="option"
                  aria-selected={i === active}
                  className={`flex w-full flex-col items-start gap-0.5 rounded-md px-3 py-2 text-left ${i === active ? 'bg-accent' : 'hover:bg-muted'}`}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => go(h)}
                  data-testid="search-hit"
                >
                  <span className="flex items-center gap-2 text-sm font-medium">
                    <I className="size-4 text-muted-foreground" />
                    <Highlight text={h.title || t('note.titlePlaceholder')} terms={terms} />
                    <span className="text-xs font-normal text-muted-foreground">{t(`search.${h.kind}`)}</span>
                  </span>
                  {h.snippet && (
                    <span className="line-clamp-2 pl-6 text-xs text-muted-foreground">
                      <Highlight text={h.snippet} terms={terms} />
                    </span>
                  )}
                </button>
              )
            })
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
