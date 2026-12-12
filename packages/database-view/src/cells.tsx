import { useT } from '@share-doc/i18n'
import {
  addOption, fileEntries, isSingleValue, linkedRowIds, readRow, rowIds, selectedOptionIds, setCell, TITLE_PROP, type PropDef,
} from '@share-doc/model'
import { Checkbox } from '@share-doc/ui-kit/components/checkbox'
import {
  Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList,
} from '@share-doc/ui-kit/components/command'
import { Popover, PopoverContent, PopoverTrigger } from '@share-doc/ui-kit/components/popover'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { Check, ExternalLink, Maximize2 } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { optionClass } from './colors'
import { useDb } from './context'
import { FileCell, ImageThumbs } from './files'
import { PersonEditor } from './people'

export function OptionBadge({ name, color, className }: { name: string; color?: string; className?: string }) {
  return (
    <span className={cn('inline-flex max-w-full items-center truncate rounded px-1.5 py-0.5 text-xs leading-4', optionClass(color), className)}>
      {name}
    </span>
  )
}

/** 失焦或按 Enter 才寫入的文字輸入框（避免每個字都觸發重新查詢與排序跳動）。 */
function CommitInput(props: {
  value: string
  onCommit: (v: string) => void
  className?: string
  placeholder?: string
  inputMode?: 'decimal' | 'text' | 'url'
  testId?: string
  type?: string
}) {
  const [v, setV] = useState(props.value)
  useEffect(() => setV(props.value), [props.value])
  const commit = () => v !== props.value && props.onCommit(v)
  return (
    <input
      data-testid={props.testId}
      type={props.type ?? 'text'}
      inputMode={props.inputMode}
      className={cn('w-full min-w-0 bg-transparent px-2 py-1.5 text-sm outline-none focus:bg-background focus:ring-2 focus:ring-ring/40', props.className)}
      value={v}
      placeholder={props.placeholder}
      onChange={(e) => setV(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
          commit()
          e.currentTarget.blur()
        }
        if (e.key === 'Escape') {
          setV(props.value)
          e.currentTarget.blur()
        }
      }}
    />
  )
}

function SelectEditor({ prop, rowId, value, multi }: { prop: PropDef; rowId: string; value: unknown; multi: boolean }) {
  const t = useT()
  const { doc } = useDb()
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const valid = selectedOptionIds(prop, value)
  const toggle = (id: string) => {
    if (multi) setCell(doc, rowId, prop.id, valid.includes(id) ? valid.filter((x) => x !== id) : [...valid, id])
    else {
      setCell(doc, rowId, prop.id, valid[0] === id ? null : id)
      setOpen(false)
    }
  }
  const exact = prop.options.some((o) => o.name === query.trim())
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button className="flex min-h-8 w-full flex-wrap items-center gap-1 px-2 py-1 text-left" data-testid={`cell-${prop.id}`}>
          {valid.map((id) => {
            const o = prop.options.find((x) => x.id === id)!
            return <OptionBadge key={id} name={o.name} color={o.color} />
          })}
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-64 p-0" align="start">
        <Command>
          <CommandInput placeholder={t('database.selectOrCreate')} value={query} onValueChange={setQuery} />
          <CommandList>
            <CommandEmpty>{t('database.noValue')}</CommandEmpty>
            <CommandGroup>
              {prop.options.map((o) => (
                <CommandItem key={o.id} value={o.name} onSelect={() => toggle(o.id)}>
                  <Check className={cn('size-4', !valid.includes(o.id) && 'opacity-0')} />
                  <OptionBadge name={o.name} color={o.color} />
                </CommandItem>
              ))}
            </CommandGroup>
            {query.trim() && !exact && (
              <CommandGroup forceMount>
                <CommandItem
                  value={`__create__${query}`}
                  onSelect={() => {
                    const id = addOption(doc, prop.id, query.trim())
                    toggle(id)
                    setQuery('')
                  }}
                >
                  {t('database.create', { name: query.trim() })}
                </CommandItem>
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

function RelationEditor({ prop, rowId, value }: { prop: PropDef; rowId: string; value: unknown }) {
  const t = useT()
  const { doc, targets, computed } = useDb()
  const [open, setOpen] = useState(false)
  const target = prop.target ? targets.get(prop.target) : undefined
  const single = isSingleValue(prop)
  const ids = linkedRowIds(prop, value, target ? (id) => readRow(target, id) !== null : undefined)
  const links = computed(rowId, prop.id)?.links ?? []
  const options = target
    ? rowIds(target).map((id) => ({ id, title: String(readRow(target, id)?.[TITLE_PROP] ?? '') || t('database.untitled') }))
    : []
  const toggle = (id: string) => {
    if (single) {
      // 只能連一筆：選另一筆就取代，再點同一筆就清掉
      setCell(doc, rowId, prop.id, ids.includes(id) ? null : [id])
      setOpen(false)
    } else setCell(doc, rowId, prop.id, ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id])
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button className="flex min-h-8 w-full flex-wrap items-center gap-1 px-2 py-1 text-left" data-testid={`cell-${prop.id}`}>
          {links.map((l) => (
            <span key={l.id} className="truncate rounded bg-muted px-1.5 py-0.5 text-xs underline decoration-dotted">
              {l.title || t('database.untitled')}
            </span>
          ))}
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-72 p-0" align="start">
        <Command>
          <CommandInput placeholder={t('database.searchRows')} />
          <CommandList>
            <CommandEmpty>{t('database.noRows')}</CommandEmpty>
            <CommandGroup>
              {options.map((o) => (
                <CommandItem key={o.id} value={`${o.title} ${o.id}`} onSelect={() => toggle(o.id)}>
                  <Check className={cn('size-4', !ids.includes(o.id) && 'opacity-0')} />
                  {o.title}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

function ComputedCell({ prop, rowId }: { prop: PropDef; rowId: string }) {
  const t = useT()
  const c = useDb().computed(rowId, prop.id)
  if (c?.error) {
    return (
      <span className="block truncate px-2 py-1.5 text-xs text-destructive" title={c.error} data-testid={`cell-${prop.id}`}>
        ⚠ {c.error}
      </span>
    )
  }
  return (
    <span className="block truncate px-2 py-1.5 text-sm" title={t('database.computedReadonly')} data-testid={`cell-${prop.id}`}>
      {c?.display ?? ''}
    </span>
  )
}

/** 只能檢視時的儲存格：顯示值，沒有任何編輯的操作（標題還是可以打開那一列）。 */
function ReadOnlyCell({ prop, rowId, value, compact }: { prop: PropDef; rowId: string; value: unknown; compact?: boolean }): ReactNode {
  const t = useT()
  const { openRow, people } = useDb()
  const text = (s: string, cls = '') => (
    <span className={`block truncate px-2 py-1.5 text-sm ${cls}`} data-testid={`cell-${prop.id}`}>
      {s}
    </span>
  )
  const ids = Array.isArray(value) ? value.map(String) : typeof value === 'string' ? [value] : []
  switch (prop.type) {
    case 'title':
      return (
        <div className="flex items-center" data-testid="cell-title">
          <span className="block min-w-0 flex-1 truncate px-2 py-1.5 text-sm font-medium" data-testid="title-text">
            {String(value ?? '') || t('database.untitled')}
          </span>
          {!compact && (
            <button className="mr-1 flex shrink-0 items-center gap-1 rounded border bg-background px-1.5 py-0.5 text-xs text-muted-foreground" onClick={() => openRow(rowId)} data-testid="open-row">
              <Maximize2 className="size-3" />
              {t('database.openRow')}
            </button>
          )}
        </div>
      )
    case 'checkbox':
      return (
        <div className="flex h-8 items-center px-2">
          <Checkbox checked={value === true} disabled data-testid={`cell-${prop.id}`} aria-label={prop.name} />
        </div>
      )
    case 'number':
      return text(value === undefined || value === null ? '' : String(value), 'text-right tabular-nums')
    case 'url':
      return typeof value === 'string' && /^https?:\/\//.test(value) ? (
        <a href={value} target="_blank" rel="noopener noreferrer" className="block truncate px-2 py-1.5 text-sm text-primary" data-testid={`cell-${prop.id}`}>
          {value}
        </a>
      ) : (
        text(String(value ?? ''))
      )
    case 'select':
    case 'multi_select':
      return (
        <div className="flex min-h-8 flex-wrap items-center gap-1 px-2 py-1" data-testid={`cell-${prop.id}`}>
          {ids.map((id) => {
            const o = prop.options.find((x) => x.id === id)
            return o ? <OptionBadge key={id} name={o.name} color={o.color} /> : null
          })}
        </div>
      )
    case 'person':
      return text(ids.map((id) => people.find((p) => p.id === id)?.name ?? '').filter(Boolean).join(', '))
    case 'file':
      return text(fileEntries(value).map((f) => f.name).join(', '))
    case 'image':
      return (
        <div className="flex min-h-8 items-center px-2 py-1" data-testid={`cell-${prop.id}`}>
          <ImageThumbs value={value} />
        </div>
      )
    case 'relation':
    case 'rollup':
    case 'formula':
      return <ComputedCell prop={prop} rowId={rowId} />
    case 'date':
      return text(typeof value === 'string' ? value.replace('T', ' ') : '')
    case 'text':
      return text(String(value ?? ''))
  }
}

/** 依欄位型別顯示並編輯一個儲存格。 */
export function Cell({ prop, rowId, values, compact }: { prop: PropDef; rowId: string; values: Record<string, unknown>; compact?: boolean }): ReactNode {
  const t = useT()
  const { doc, openRow, readOnly } = useDb()
  const value = values[prop.id]
  if (readOnly) return <ReadOnlyCell prop={prop} rowId={rowId} value={value} compact={compact} />
  const set = (v: unknown) => setCell(doc, rowId, prop.id, v)
  switch (prop.type) {
    case 'title':
      return (
        <div className="group/title flex items-center" data-testid="cell-title">
          <CommitInput value={String(value ?? '')} onCommit={set} placeholder={t('database.untitled')} className="font-medium" testId="title-input" />
          {!compact && (
            <button
              className="mr-1 hidden shrink-0 items-center gap-1 rounded border bg-background px-1.5 py-0.5 text-xs text-muted-foreground group-hover/title:flex sd-touch-flex"
              onClick={() => openRow(rowId)}
              data-testid="open-row"
            >
              <Maximize2 className="size-3" />
              {t('database.openRow')}
            </button>
          )}
        </div>
      )
    case 'text':
      return <CommitInput value={String(value ?? '')} onCommit={set} testId={`cell-${prop.id}`} />
    case 'url':
      return (
        <div className="group/url flex items-center">
          <CommitInput value={String(value ?? '')} onCommit={set} inputMode="url" className="text-primary underline-offset-2" testId={`cell-${prop.id}`} />
          {typeof value === 'string' && /^https?:\/\//.test(value) && (
            <a href={value} target="_blank" rel="noopener noreferrer" className="mr-1 hidden text-muted-foreground group-hover/url:block sd-touch-block" aria-label="open link">
              <ExternalLink className="size-3.5" />
            </a>
          )}
        </div>
      )
    case 'number':
      return (
        <CommitInput
          value={value === undefined || value === null ? '' : String(value)}
          inputMode="decimal"
          className="text-right tabular-nums"
          testId={`cell-${prop.id}`}
          onCommit={(v) => {
            const n = Number(v.replace(/,/g, '').trim())
            set(v.trim() === '' || Number.isNaN(n) ? null : n)
          }}
        />
      )
    case 'checkbox':
      return (
        <div className="flex h-8 items-center px-2">
          <Checkbox checked={value === true} onCheckedChange={(c) => set(c === true ? true : null)} data-testid={`cell-${prop.id}`} aria-label={prop.name} />
        </div>
      )
    case 'date':
      return <CommitInput type="date" value={typeof value === 'string' ? value.slice(0, 10) : ''} onCommit={(v) => set(v || null)} testId={`cell-${prop.id}`} />
    case 'select':
    case 'multi_select':
      return <SelectEditor prop={prop} rowId={rowId} value={value} multi={prop.type === 'multi_select'} />
    case 'relation':
      return <RelationEditor prop={prop} rowId={rowId} value={value} />
    case 'person':
      return <PersonEditor prop={prop} rowId={rowId} value={value} />
    case 'file':
    case 'image':
      return <FileCell prop={prop} rowId={rowId} value={value} />
    case 'rollup':
    case 'formula':
      return <ComputedCell prop={prop} rowId={rowId} />
  }
}
