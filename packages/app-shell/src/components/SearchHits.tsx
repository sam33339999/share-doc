// 搜尋結果的清單：尋找視窗（SearchDialog）和「尋找與問答」頁（FindPage）共用。
import type { SearchHit } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { Database, FileCode, FileText, Rows3 } from 'lucide-react'
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import { useHost } from '../host-context'
import { markRanges } from '../search-marks'
import { useNav } from '../stores'
import { useWorkspace } from '../workspace-context'

/** 把命中的字在文字裡標出來。 */
export function Highlight({ text, terms }: { text: string; terms: readonly string[] }) {
  const ranges = markRanges(text, terms)
  if (!ranges.length) return <>{text}</>
  const parts: ReactNode[] = []
  let at = 0
  for (const [from, to] of ranges) {
    if (from > at) parts.push(<Fragment key={at}>{text.slice(at, from)}</Fragment>)
    parts.push(
      <mark key={from} className="rounded-sm bg-yellow-200 px-0.5 text-inherit dark:bg-yellow-700/60">
        {text.slice(from, to)}
      </mark>,
    )
    at = to
  }
  if (at < text.length) parts.push(<Fragment key={at}>{text.slice(at)}</Fragment>)
  return <>{parts}</>
}

/**
 * 打字的同時搜尋（停一下才送）。`active` 是 false 時不搜（視窗關著）。
 * `settled` 是目前的結果對應哪個查詢：跟輸入框不一樣就是還在等。
 */
export function useSearchHits(query: string, active: boolean, limit = 50): { hits: SearchHit[]; settled: string } {
  const { host, registry } = useHost()
  const [result, setResult] = useState<{ hits: SearchHit[]; settled: string }>({ hits: [], settled: '' })
  const seq = useRef(0)
  useEffect(() => {
    if (!active) return
    const my = ++seq.current
    const q = query.trim()
    if (!q) {
      setResult({ hits: [], settled: '' })
      return
    }
    const timer = setTimeout(async () => {
      await registry.flush() // 先把剛打的字送到 Rust，搜尋結果才會是最新的
      const hits = await host.search(q, limit)
      if (my === seq.current) setResult({ hits, settled: q })
    }, 120)
    return () => clearTimeout(timer)
  }, [query, active, limit, host, registry])
  return result
}

/** 打開搜尋結果：資料列整頁打開，其他打開那一頁。 */
export function useOpenHit(): (h: SearchHit) => void {
  const open = useNav((s) => s.open)
  const openRow = useNav((s) => s.openRow)
  return (h) => (h.kind === 'row' && h.dbId ? openRow(h.dbId, h.id) : open(h.id))
}

const ICON = { database: Database, row: Rows3, html: FileCode, note: FileText } as const

export function HitRow({ hit, active, onHover, onOpen }: { hit: SearchHit; active: boolean; onHover?: () => void; onOpen: () => void }) {
  const t = useT()
  const { tree } = useWorkspace()
  const I = ICON[hit.kind]
  const db = hit.dbId ? tree.get(hit.dbId)?.title : undefined
  return (
    <button
      role="option"
      aria-selected={active}
      className={`flex w-full flex-col items-start gap-0.5 rounded-md px-3 py-2 text-left ${active ? 'bg-accent' : 'hover:bg-muted'}`}
      onMouseEnter={onHover}
      onClick={onOpen}
      data-testid="search-hit"
    >
      <span className="flex items-center gap-2 text-sm font-medium">
        <I className="size-4 shrink-0 text-muted-foreground" />
        <Highlight text={hit.title || t('note.titlePlaceholder')} terms={hit.terms} />
        <span className="text-xs font-normal text-muted-foreground" data-testid="search-hit-kind">
          {t(`search.${hit.kind}`)}
          {/* 資料列：屬於哪個資料庫 */}
          {db ? ` · ${db}` : ''}
        </span>
      </span>
      {hit.snippet && (
        <span className="line-clamp-2 pl-6 text-xs text-muted-foreground">
          <Highlight text={hit.snippet} terms={hit.terms} />
        </span>
      )}
    </button>
  )
}
