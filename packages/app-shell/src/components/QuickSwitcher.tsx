import { useT } from '@share-doc/i18n'
import { ancestors, createNode, isInTrash } from '@share-doc/model'
import { Command, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@share-doc/ui-kit/components/command'
import { Plus, Search } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useAiChat } from '../ai/chat'
import { getRecent, rankSwitcher } from '../recent'
import { matchShortcut, shortcutText } from '../shortcuts'
import { useNav } from '../stores'
import { useWorkspace } from '../workspace-context'
import { useReadOnly } from './SyncPanel'
import { kindIcon } from './TreeView'

/** 一次最多列幾筆（排序在我們這邊做，cmdk 只負責鍵盤操作）。 */
const LIMIT = 50
const CREATE = '__create__'
const SEARCH = '__search__'

export function QuickSwitcher() {
  const t = useT()
  const { doc, tree, info } = useWorkspace()
  const { switcherOpen, setSwitcherOpen, open, openSearch, current } = useNav()
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState('')
  const readOnly = useReadOnly()
  const latestQuery = useRef(query)
  latestQuery.current = query

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!matchShortcut(e, 'switcher')) return
      e.preventDefault()
      // 連按：第一次快速切換，開著時再按一次（aiQuick 的那組鍵）換成 AI 懸浮視窗，再按一次換回來
      const ai = useAiChat.getState()
      if (useNav.getState().switcherOpen && matchShortcut(e, 'aiQuick')) {
        setSwitcherOpen(false)
        ai.setQuickOpen(true, latestQuery.current.trim() || null)
      } else {
        if (ai.quickOpen) ai.setQuickOpen(false)
        setSwitcherOpen(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [setSwitcherOpen])

  // 打開時清空（從指令面板過來的話，帶著在那邊打的字）
  useEffect(() => {
    if (!switcherOpen) return
    setQuery(useNav.getState().switcherSeed ?? '')
    useNav.setState({ switcherSeed: null })
  }, [switcherOpen])

  // 打開時讀一次最近開過的清單（關著的時候不用算）
  const recent = useMemo(() => (switcherOpen ? getRecent(info.id) : []), [switcherOpen, info.id])
  // 也是打開時才算：關著的時候改標題（每打一個字檔案樹就變一次）不用每次掃過所有頁面
  const all = useMemo(
    () =>
      switcherOpen
        ? [...tree.values()]
            .filter((n) => n.kind !== 'folder' && !isInTrash(tree, n.id))
            .map((n) => ({ id: n.id, kind: n.kind, title: n.title || t('note.titlePlaceholder'), path: ancestors(tree, n.id).map((a) => a.title).join(' / ') }))
        : [],
    [switcherOpen, tree, t],
  )
  const results = useMemo(
    () => (switcherOpen ? rankSwitcher(all, query, recent, current).slice(0, LIMIT) : []),
    [switcherOpen, all, query, recent, current],
  )
  const q = query.trim()

  // 結果改變時選第一筆（沒有結果時選「建立」）
  useEffect(() => {
    setSelected(results[0]?.id ?? (q ? CREATE : ''))
  }, [results, q])

  const go = (id: string) => {
    open(id)
    setSwitcherOpen(false)
  }

  return (
    <CommandDialog open={switcherOpen} onOpenChange={setSwitcherOpen} title={t('switcher.title')} description={t('switcher.description')}>
      <Command shouldFilter={false} value={selected} onValueChange={setSelected} loop>
        <CommandInput placeholder={t('switcher.placeholder')} value={query} onValueChange={setQuery} data-testid="switcher-input" />
        <CommandList>
          <CommandEmpty>{t('switcher.empty')}</CommandEmpty>
          {results.length > 0 && (
            <CommandGroup heading={q ? undefined : t('switcher.recent')}>
              {results.map((n) => {
                const Icon = kindIcon(n.kind)
                return (
                  <CommandItem key={n.id} value={n.id} onSelect={() => go(n.id)} data-testid="switcher-item">
                    <Icon />
                    <span className="truncate">{n.title}</span>
                    {n.path && <span className="ml-auto truncate text-xs text-muted-foreground">{n.path}</span>}
                  </CommandItem>
                )
              })}
            </CommandGroup>
          )}
          {q && !readOnly && (
            <CommandGroup forceMount>
              <CommandItem value={CREATE} onSelect={() => go(createNode(doc, { kind: 'note', title: q }))} data-testid="switcher-create">
                <Plus />
                {t('switcher.create', { title: q })}
              </CommandItem>
              <CommandItem value={SEARCH} onSelect={() => openSearch(q)} data-testid="switcher-search">
                <Search />
                {t('switcher.searchContent', { query: q })}
              </CommandItem>
            </CommandGroup>
          )}
        </CommandList>
        <div className="border-t px-3 py-1.5 text-xs text-muted-foreground" data-testid="switcher-ai-hint">
          {t('switcher.aiHint', { key: shortcutText('aiQuick') })}
        </div>
      </Command>
    </CommandDialog>
  )
}
