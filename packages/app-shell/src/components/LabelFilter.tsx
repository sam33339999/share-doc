// 側欄的「依標籤篩選」：一列選標籤的選單；選了之後下面改成貼著那個標籤的筆記清單（LabelNotes，取代檔案樹）。
import { optionClass } from '@share-doc/database-view'
import { useT } from '@share-doc/i18n'
import { isInTrash, nodesWithLabel } from '@share-doc/model'
import { Button } from '@share-doc/ui-kit/components/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@share-doc/ui-kit/components/dropdown-menu'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { ChevronDown, FileText, Tag, X } from 'lucide-react'
import { useEffect, useMemo } from 'react'
import { useLabelFilter } from '../label-filter'
import { useLabelCounts, useLabels } from '../labels'
import { useNav } from '../stores'
import { useWorkspace } from '../workspace-context'

/** 目前篩選的標籤（標籤被刪掉就取消篩選）。 */
export function useActiveLabel() {
  const { doc } = useWorkspace()
  const labels = useLabels(doc)
  const labelId = useLabelFilter((s) => s.labelId)
  const active = labels.find((l) => l.id === labelId) ?? null
  useEffect(() => {
    if (labelId && !active) useLabelFilter.getState().set(null)
  }, [labelId, active])
  return active
}

/** 樹上面那一列。工作區還沒有標籤時不顯示。 */
export function LabelFilterBar() {
  const t = useT()
  const { doc } = useWorkspace()
  const labels = useLabels(doc)
  const counts = useLabelCounts(doc)
  const active = useActiveLabel()
  const set = useLabelFilter((s) => s.set)
  if (!labels.length) return null
  return (
    <div className="flex items-center gap-1 px-2 pb-1.5" data-testid="label-filter">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="xs" className="h-6 min-w-0 flex-1 justify-start gap-1.5 text-muted-foreground" data-testid="label-filter-button">
            <Tag className="shrink-0" />
            {active ? (
              <>
                <span className={`truncate rounded px-1.5 text-xs ${optionClass(active.color)}`}>{active.name}</span>
                <span className="shrink-0 tabular-nums">{t('labels.count', { count: counts[active.id] ?? 0 })}</span>
              </>
            ) : (
              <span className="truncate">{t('labels.filter.button')}</span>
            )}
            <ChevronDown className="ml-auto shrink-0" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-56" data-testid="label-filter-menu">
          {labels.map((l) => (
            <DropdownMenuItem key={l.id} onSelect={() => set(l.id)} data-testid="label-filter-option" data-label={l.name}>
              <span className={`truncate rounded px-1.5 text-xs ${optionClass(l.color)}`}>{l.name}</span>
              <span className="ml-auto text-xs text-muted-foreground tabular-nums">{counts[l.id] ?? 0}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {active && (
        <Button variant="ghost" size="icon-xs" aria-label={t('labels.filter.clear')} title={t('labels.filter.clear')} onClick={() => set(null)} data-testid="label-filter-clear">
          <X />
        </Button>
      )}
    </div>
  )
}

/** 貼著某個標籤的筆記（不含垃圾桶裡的），依標題排。 */
export function LabelNotes({ labelId, name }: { labelId: string; name: string }) {
  const t = useT()
  const { doc, tree } = useWorkspace()
  // 貼／拿掉標籤時每個標籤的篇數會變：跟著重算
  const count = useLabelCounts(doc)[labelId]
  const current = useNav((s) => s.current)
  const open = useNav((s) => s.open)
  const notes = useMemo(
    () =>
      nodesWithLabel(doc, labelId)
        .map((id) => tree.get(id))
        .filter((n) => !!n && !isInTrash(tree, n.id))
        .map((n) => n!)
        .sort((a, b) => a.title.localeCompare(b.title) || (a.id < b.id ? -1 : 1)),
    [doc, tree, labelId, count],
  )
  if (!notes.length) return <p className="px-3 py-2 text-xs text-muted-foreground" data-testid="label-notes-empty">{t('labels.filter.empty', { name })}</p>
  return (
    <ul className="px-1" aria-label={t('labels.filter.showing', { name })} data-testid="label-notes">
      {notes.map((n) => (
        <li key={n.id}>
          <button
            type="button"
            className={cn('flex h-7 w-full items-center gap-1 rounded-md pr-2 pl-2 text-left text-sm hover:bg-sidebar-accent', current === n.id && 'bg-sidebar-accent font-medium')}
            onClick={() => open(n.id)}
            data-testid="label-note"
            data-node-id={n.id}
          >
            <FileText className="size-4 shrink-0 text-muted-foreground" />
            <span className={cn('truncate', !n.title && 'text-muted-foreground')} title={n.title || t('note.titlePlaceholder')}>{n.title || t('note.titlePlaceholder')}</span>
          </button>
        </li>
      ))}
    </ul>
  )
}
