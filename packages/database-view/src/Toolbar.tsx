import { useT } from '@share-doc/i18n'
import {
  addView, BOARD_GROUP_TYPES, deleteView, filterOps, isFileType, opNeedsValue, updateView, type FilterDef, type PropDef, type SortDef, type ViewDef,
  type ViewType,
} from '@share-doc/model'
import { Button } from '@share-doc/ui-kit/components/button'
import { Checkbox } from '@share-doc/ui-kit/components/checkbox'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@share-doc/ui-kit/components/dropdown-menu'
import { Input } from '@share-doc/ui-kit/components/input'
import { Popover, PopoverContent, PopoverTrigger } from '@share-doc/ui-kit/components/popover'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { ArrowUpDown, CalendarDays, Columns3, Filter, Image as ImageIcon, KanbanSquare, LayoutGrid, Layers, List, Plus, Table2, X } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { useDb } from './context'

const sel = 'h-8 rounded-md border bg-background px-2 text-sm'

const VIEW_ICONS: Record<ViewType, typeof Table2> = { table: Table2, board: KanbanSquare, calendar: CalendarDays, list: List, gallery: LayoutGrid }

function FilterValue({ prop, filter, onChange }: { prop: PropDef; filter: FilterDef; onChange: (v: unknown) => void }) {
  const t = useT()
  const { people } = useDb()
  if (!opNeedsValue(filter.op)) return null
  if (prop.type === 'person') {
    return (
      <select className={sel} value={String(filter.value ?? '')} onChange={(e) => onChange(e.target.value)} data-testid="filter-value">
        <option value="">—</option>
        {people.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
    )
  }
  if (prop.type === 'select' || prop.type === 'multi_select') {
    return (
      <select className={sel} value={String(filter.value ?? '')} onChange={(e) => onChange(e.target.value)} data-testid="filter-value">
        <option value="">—</option>
        {prop.options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
      </select>
    )
  }
  return (
    <Input
      className="h-8 w-36"
      type={prop.type === 'date' ? 'date' : 'text'}
      inputMode={prop.type === 'number' ? 'decimal' : undefined}
      value={String(filter.value ?? '')}
      placeholder={t('database.value')}
      onChange={(e) => onChange(e.target.value)}
      data-testid="filter-value"
    />
  )
}

function FilterEditor({ view }: { view: ViewDef }) {
  const t = useT()
  const { doc, props } = useDb()
  const filterable = props.filter((p) => p.type !== 'relation' || true)
  const set = (filters: FilterDef[], filterMode = view.filterMode) => updateView(doc, view.id, { filters, filterMode })
  return (
    <div className="flex flex-col gap-2" data-testid="filter-editor">
      {view.filters.length > 1 && (
        <select className={cn(sel, 'self-start')} value={view.filterMode} onChange={(e) => set(view.filters, e.target.value as 'and' | 'or')}>
          <option value="and">{t('database.and')}</option>
          <option value="or">{t('database.or')}</option>
        </select>
      )}
      {view.filters.map((f, i) => {
        const prop = props.find((p) => p.id === f.prop)
        const ops = prop ? filterOps(prop.type).filter((o) => prop.type !== 'relation' || !opNeedsValue(o)) : []
        const patch = (p: Partial<FilterDef>) => set(view.filters.map((x, j) => (j === i ? { ...x, ...p } : x)))
        return (
          <div key={i} className="flex items-center gap-1.5" data-testid="filter-row">
            <select
              className={sel}
              value={f.prop}
              onChange={(e) => {
                const np = props.find((p) => p.id === e.target.value)!
                const nops = filterOps(np.type).filter((o) => np.type !== 'relation' || !opNeedsValue(o))
                patch({ prop: np.id, op: nops[0]!, value: undefined })
              }}
              data-testid="filter-prop"
            >
              {filterable.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <select className={sel} value={f.op} onChange={(e) => patch({ op: e.target.value })} data-testid="filter-op">
              {ops.map((o) => (
                <option key={o} value={o}>
                  {t(`database.ops.${o}`)}
                </option>
              ))}
            </select>
            {prop && <FilterValue prop={prop} filter={f} onChange={(value) => patch({ value })} />}
            <Button variant="ghost" size="icon-xs" aria-label={t('database.remove')} onClick={() => set(view.filters.filter((_, j) => j !== i))}>
              <X />
            </Button>
          </div>
        )
      })}
      <Button
        variant="ghost"
        size="sm"
        className="self-start"
        data-testid="add-filter"
        onClick={() => {
          const p = props[0]!
          set([...view.filters, { prop: p.id, op: filterOps(p.type)[0]! }])
        }}
      >
        <Plus /> {t('database.addFilter')}
      </Button>
    </div>
  )
}

function SortEditor({ view }: { view: ViewDef }) {
  const t = useT()
  const { doc, props } = useDb()
  const set = (sorts: SortDef[]) => updateView(doc, view.id, { sorts })
  return (
    <div className="flex flex-col gap-2" data-testid="sort-editor">
      {view.sorts.map((s, i) => (
        <div key={i} className="flex items-center gap-1.5" data-testid="sort-row">
          <select className={sel} value={s.prop} onChange={(e) => set(view.sorts.map((x, j) => (j === i ? { ...x, prop: e.target.value } : x)))} data-testid="sort-prop">
            {props.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <select className={sel} value={s.desc ? 'desc' : 'asc'} onChange={(e) => set(view.sorts.map((x, j) => (j === i ? { ...x, desc: e.target.value === 'desc' } : x)))} data-testid="sort-dir">
            <option value="asc">{t('database.asc')}</option>
            <option value="desc">{t('database.desc')}</option>
          </select>
          <Button variant="ghost" size="icon-xs" aria-label={t('database.remove')} onClick={() => set(view.sorts.filter((_, j) => j !== i))}>
            <X />
          </Button>
        </div>
      ))}
      <Button variant="ghost" size="sm" className="self-start" data-testid="add-sort" onClick={() => set([...view.sorts, { prop: props[0]!.id }])}>
        <Plus /> {t('database.addSort')}
      </Button>
    </div>
  )
}

function ToolButton({ icon, label, active, children, testId }: { icon: ReactNode; label: string; active?: boolean; children: ReactNode; testId: string }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="sm" className={cn(active && 'text-primary')} data-testid={testId}>
          {icon}
          {label}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-auto min-w-72 max-w-[90vw]">
        {children}
      </PopoverContent>
    </Popover>
  )
}

export function Toolbar({ views, view, onSelectView, onNewRow, shown, total }: {
  views: ViewDef[]
  view: ViewDef
  onSelectView: (id: string) => void
  onNewRow: () => void
  shown: number
  total: number
}) {
  const t = useT()
  const { doc, props, readOnly } = useDb()
  const [renaming, setRenaming] = useState<string | null>(null)
  const groupable = props.filter((p) => BOARD_GROUP_TYPES.includes(p.type))
  // 只能檢視：可以切換檢視，但檢視的設定（篩選、排序…）是大家共用的，不能改
  if (readOnly) {
    return (
      <div className="flex flex-wrap items-center gap-1 border-b px-2 py-1" data-region="db-toolbar">
        <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto max-md:basis-full [&>*]:shrink-0" role="tablist">
          {views.map((v) => {
            const Icon = VIEW_ICONS[v.type] ?? Table2
            return (
              <button
                key={v.id}
                role="tab"
                aria-selected={v.id === view.id}
                className={cn('flex items-center gap-1 rounded-md px-2 py-1 text-sm whitespace-nowrap', v.id === view.id && 'bg-muted')}
                onClick={() => onSelectView(v.id)}
                data-testid="view-tab"
              >
                <Icon className="size-4" />
                {v.name}
              </button>
            )
          })}
        </div>
        <span className="px-2 text-xs text-muted-foreground" data-testid="row-count">
          {shown === total ? t('database.rows', { count: total }) : t('database.filteredRows', { shown, total })}
        </span>
      </div>
    )
  }
  return (
    <div className="flex flex-wrap items-center gap-1 border-b px-2 py-1" data-region="db-toolbar">
      <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto max-md:basis-full [&>*]:shrink-0" role="tablist">
        {views.map((v) => (
          <DropdownMenu key={v.id}>
            <div className={cn('flex items-center rounded-md', v.id === view.id && 'bg-muted')}>
              <button
                role="tab"
                aria-selected={v.id === view.id}
                className="flex items-center gap-1 px-2 py-1 text-sm whitespace-nowrap"
                onClick={() => onSelectView(v.id)}
                onDoubleClick={() => setRenaming(v.id)}
                data-testid="view-tab"
              >
                {(() => {
                  const Icon = VIEW_ICONS[v.type] ?? Table2
                  return <Icon className="size-4" />
                })()}
                {renaming === v.id ? (
                  <input
                    autoFocus
                    className="w-24 bg-transparent outline-none"
                    defaultValue={v.name}
                    onBlur={(e) => {
                      if (e.target.value.trim()) updateView(doc, v.id, { name: e.target.value.trim() })
                      setRenaming(null)
                    }}
                    onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && e.currentTarget.blur()}
                  />
                ) : (
                  v.name
                )}
              </button>
              {v.id === view.id && (
                <DropdownMenuTrigger className="px-1 text-muted-foreground" aria-label="view menu">
                  ⋯
                </DropdownMenuTrigger>
              )}
            </div>
            <DropdownMenuContent>
              <DropdownMenuItem onSelect={() => setRenaming(v.id)}>{t('database.renameView')}</DropdownMenuItem>
              <DropdownMenuItem variant="destructive" disabled={views.length <= 1} onSelect={() => deleteView(doc, v.id)}>
                {t('database.deleteView')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ))}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label={t('database.newView')} data-testid="add-view">
              <Plus />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem onSelect={() => onSelectView(addView(doc, 'table', t('database.defaultView')))}>
              <Table2 /> {t('database.addTable')}
            </DropdownMenuItem>
            <DropdownMenuItem
              data-testid="add-board"
              onSelect={() => onSelectView(addView(doc, 'board', t('database.boardView'), (['select', 'multi_select', 'person', 'relation'] as const).map((type) => props.find((p) => p.type === type)).find(Boolean)?.id ?? null))}
            >
              <KanbanSquare /> {t('database.addBoard')}
            </DropdownMenuItem>
            <DropdownMenuItem
              data-testid="add-calendar"
              onSelect={() => onSelectView(addView(doc, 'calendar', t('database.calendarView'), null, props.find((p) => p.type === 'date')?.id ?? null))}
            >
              <CalendarDays /> {t('database.addCalendar')}
            </DropdownMenuItem>
            <DropdownMenuItem
              data-testid="add-list"
              // 列表預設只顯示標題，要顯示的欄位在「欄位」裡勾
              onSelect={() => onSelectView(addView(doc, 'list', t('database.listView'), null, null, { hidden: props.filter((p) => p.type !== 'title').map((p) => p.id) }))}
            >
              <List /> {t('database.addList')}
            </DropdownMenuItem>
            <DropdownMenuItem
              data-testid="add-gallery"
              onSelect={() =>
                onSelectView(
                  addView(doc, 'gallery', t('database.galleryView'), null, null, {
                    hidden: props.filter((p) => p.type !== 'title').map((p) => p.id),
                    // 有圖片欄位（沒有就檔案欄位）就用它當封面，不然用正文的第一張圖
                    cover: (props.find((p) => p.type === 'image') ?? props.find((p) => p.type === 'file'))?.id ?? 'body',
                  }),
                )
              }
            >
              <LayoutGrid /> {t('database.addGallery')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <span className="px-2 text-xs text-muted-foreground" data-testid="row-count">
        {shown === total ? t('database.rows', { count: total }) : t('database.filteredRows', { shown, total })}
      </span>
      <ToolButton icon={<Filter />} label={t('database.filter')} active={view.filters.length > 0} testId="filter-button">
        <FilterEditor view={view} />
      </ToolButton>
      <ToolButton icon={<ArrowUpDown />} label={t('database.sort')} active={view.sorts.length > 0} testId="sort-button">
        <SortEditor view={view} />
      </ToolButton>
      {view.type === 'calendar' ? (
        <ToolButton icon={<CalendarDays />} label={t('database.dateProp')} active={!!view.dateProp} testId="date-prop-button">
          <select
            className={sel}
            value={view.dateProp ?? ''}
            onChange={(e) => updateView(doc, view.id, { dateProp: e.target.value || null })}
            data-testid="date-prop-select"
          >
            <option value="">{t('database.chooseDateProp')}</option>
            {props
              .filter((p) => p.type === 'date')
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
          </select>
        </ToolButton>
      ) : view.type === 'gallery' ? (
        <ToolButton icon={<ImageIcon />} label={t('database.cover')} active={!!view.cover} testId="cover-button">
          <select className={sel} value={view.cover ?? ''} onChange={(e) => updateView(doc, view.id, { cover: e.target.value || null })} data-testid="cover-select">
            <option value="">{t('database.coverNone')}</option>
            <option value="body">{t('database.coverBody')}</option>
            {props
              .filter((p) => isFileType(p.type))
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
          </select>
        </ToolButton>
      ) : view.type === 'list' ? null : (
        <ToolButton icon={<Layers />} label={t('database.group')} active={!!view.groupBy} testId="group-button">
          <div className="flex flex-col gap-2">
            <select
              className={sel}
              value={view.groupBy ?? ''}
              onChange={(e) => updateView(doc, view.id, { groupBy: e.target.value || null })}
              data-testid="group-select"
            >
              {view.type !== 'board' && <option value="">{t('database.noGroup')}</option>}
              {groupable.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
        </ToolButton>
      )}
      <ToolButton icon={<Columns3 />} label={t('database.properties')} testId="props-button">
        <div className="flex flex-col gap-1">
          {props.filter((p) => p.type !== 'title').map((p) => (
            <label key={p.id} className="flex items-center gap-2 text-sm" data-testid="prop-toggle">
              <Checkbox
                checked={!view.hidden.includes(p.id)}
                onCheckedChange={(c) => updateView(doc, view.id, { hidden: c ? view.hidden.filter((h) => h !== p.id) : [...view.hidden, p.id] })}
              />
              {p.name}
            </label>
          ))}
        </div>
      </ToolButton>
      <DropdownMenuSeparator className="hidden" />
      <Button size="sm" onClick={onNewRow} data-testid="new-row">
        <Plus /> {t('database.newRow')}
      </Button>
    </div>
  )
}
