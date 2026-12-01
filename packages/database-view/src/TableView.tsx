import type { ViewResult } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { deleteProp, deleteRow, readRow, updateView, type PropDef, type ViewDef } from '@share-doc/model'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle,
} from '@share-doc/ui-kit/components/alert-dialog'
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger,
} from '@share-doc/ui-kit/components/context-menu'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@share-doc/ui-kit/components/dropdown-menu'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { columnResizingFeature, columnSizingFeature, tableFeatures, useTable, type ColumnSizingState } from '@tanstack/react-table'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ChevronDown, Plus } from 'lucide-react'
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { Cell, OptionBadge } from './cells'
import { useDb } from './context'
import { PropertyDialog } from './PropertyDialog'

const features = tableFeatures({ columnSizingFeature, columnResizingFeature })
// 資料列由我們自己渲染（虛擬捲動）；TanStack Table 只負責欄寬和拖曳調整。
const EMPTY: Record<string, unknown>[] = []

// 用多個值的欄位分組時同一列會出現在好幾組，所以列的 React key 要帶上組別
type Item = { kind: 'group'; key: string; label: string; count: number; color?: string } | { kind: 'row'; id: string; group?: string }

const DEFAULT_WIDTH: Partial<Record<PropDef['type'], number>> = { title: 260, checkbox: 90, number: 120, date: 150 }

export function TableView({ view, result }: { view: ViewDef; result: ViewResult }) {
  const t = useT()
  const { doc, props, readOnly } = useDb()
  const columns = useMemo(
    () => props.filter((p) => !view.hidden.includes(p.id)).map((p) => ({ id: p.id, header: p.name, size: view.widths[p.id] ?? DEFAULT_WIDTH[p.type] ?? 180, minSize: 70 })),
    [props, view.hidden, view.widths],
  )
  const [sizing, setSizing] = useState<ColumnSizingState>({})
  useEffect(() => setSizing({}), [view.id])
  const table = useTable({
    features,
    columns,
    data: EMPTY,
    columnResizeMode: 'onChange',
    state: { columnSizing: sizing },
    onColumnSizingChange: (u) => setSizing((s) => (typeof u === 'function' ? u(s) : u)),
  })
  // 拖曳結束後，把欄寬寫回 view（之後會同步，也會存檔）
  const writeTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => {
    // 只能檢視：欄寬只在自己的畫面上調，不寫回共用的檢視
    if (!Object.keys(sizing).length || readOnly) return
    clearTimeout(writeTimer.current)
    writeTimer.current = setTimeout(() => updateView(doc, view.id, { widths: { ...view.widths, ...sizing } }), 400)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sizing])

  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const groupProp = view.groupBy ? props.find((p) => p.id === view.groupBy) : undefined
  const items: Item[] = useMemo(() => {
    if (!result.groups) return result.rows.map((id) => ({ kind: 'row', id }))
    return result.groups.flatMap((g): Item[] => {
      const label =
        g.key === '' ? t('database.noValue')
        : groupProp?.type === 'checkbox' ? (g.key === 'true' ? '✓' : '✗')
        : g.label || (groupProp?.type === 'relation' ? t('database.untitled') : g.key)
      const color = groupProp?.options.find((o) => o.id === g.key)?.color
      const head: Item = { kind: 'group', key: g.key, label, count: g.rows.length, color }
      return collapsed.has(g.key) ? [head] : [head, ...g.rows.map((id): Item => ({ kind: 'row', id, group: g.key }))]
    })
  }, [result, collapsed, groupProp, t])

  const scrollRef = useRef<HTMLDivElement>(null)
  const virtual = useVirtualizer({ count: items.length, getScrollElement: () => scrollRef.current, estimateSize: () => 36, overscan: 12 })
  const [editing, setEditing] = useState<string | null | undefined>(undefined)
  const [confirmDelete, setConfirmDelete] = useState<PropDef | null>(null)
  const headers = table.getHeaderGroups()[0]?.headers ?? []
  const totalWidth = headers.reduce((s, h) => s + h.getSize(), 0) + 48

  return (
    <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto" data-region="db-table" data-testid="table-view">
      <div style={{ width: totalWidth, minWidth: '100%' }} role="table">
        <div className="sticky top-0 z-10 flex border-b bg-background text-xs text-muted-foreground" role="row">
          {headers.map((h) => {
            const prop = props.find((p) => p.id === h.column.id)!
            return (
              <div key={h.id} role="columnheader" className="relative flex shrink-0 items-center border-r" style={{ width: h.getSize() }}>
                {readOnly ? (
                  <span className="flex h-8 w-full items-center truncate px-2" data-testid="column-header">
                    {prop.name}
                  </span>
                ) : (
                <DropdownMenu>
                  <DropdownMenuTrigger className="flex h-8 w-full items-center gap-1 truncate px-2 text-left hover:bg-muted" data-testid="column-header">
                    <span className="truncate">{prop.name}</span>
                    <ChevronDown className="ml-auto size-3 shrink-0 opacity-50" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start">
                    <DropdownMenuItem onSelect={() => setEditing(prop.id)}>{t('database.editProp')}</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => updateView(doc, view.id, { sorts: [{ prop: prop.id }] })}>{t('database.sortAsc')}</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => updateView(doc, view.id, { sorts: [{ prop: prop.id, desc: true }] })}>{t('database.sortDesc')}</DropdownMenuItem>
                    {prop.type !== 'title' && (
                      <>
                        <DropdownMenuItem onSelect={() => updateView(doc, view.id, { hidden: [...view.hidden, prop.id] })}>{t('database.hide')}</DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem variant="destructive" onSelect={() => setConfirmDelete(prop)}>
                          {t('database.deleteProp')}
                        </DropdownMenuItem>
                      </>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
                )}
                {result.propErrors[prop.id] && <span className="absolute top-0 right-3 text-destructive" title={result.propErrors[prop.id]}>⚠</span>}
                <div
                  onMouseDown={h.getResizeHandler()}
                  onTouchStart={h.getResizeHandler()}
                  className="absolute top-0 right-0 h-full w-1.5 cursor-col-resize hover:bg-primary/40"
                  data-testid="column-resizer"
                />
              </div>
            )
          })}
          {!readOnly && (
            <button className="flex h-8 w-12 shrink-0 items-center justify-center hover:bg-muted" aria-label={t('database.newProp')} onClick={() => setEditing(null)} data-testid="add-prop">
              <Plus className="size-4" />
            </button>
          )}
        </div>
        <div style={{ height: virtual.getTotalSize(), position: 'relative' }} role="rowgroup">
          {virtual.getVirtualItems().map((vi) => {
            const item = items[vi.index]!
            const style = { position: 'absolute' as const, top: 0, left: 0, width: '100%', transform: `translateY(${vi.start}px)` }
            if (item.kind === 'group') {
              return (
                <div key={`g:${item.key}`} ref={virtual.measureElement} data-index={vi.index} style={style} className="flex h-9 items-center gap-2 border-b bg-muted/40 px-2 text-sm" data-testid="group-header">
                  <button onClick={() => setCollapsed((s) => { const n = new Set(s); if (n.has(item.key)) n.delete(item.key); else n.add(item.key); return n })} aria-label="toggle group">
                    <ChevronDown className={cn('size-4 transition-transform', collapsed.has(item.key) && '-rotate-90')} />
                  </button>
                  {item.color ? <OptionBadge name={item.label} color={item.color} /> : <span className="font-medium">{item.label}</span>}
                  <span className="text-xs text-muted-foreground">{item.count}</span>
                </div>
              )
            }
            const values = readRow(doc, item.id) ?? {}
            const row = (
              <div ref={virtual.measureElement} data-index={vi.index} style={style} className="flex border-b hover:bg-muted/30" role="row" data-testid="table-row" data-row-id={item.id}>
                {headers.map((h) => {
                  const prop = props.find((p) => p.id === h.column.id)!
                  return (
                    <div key={h.id} role="cell" className="shrink-0 overflow-hidden border-r" style={{ width: h.getSize() }}>
                      <Cell prop={prop} rowId={item.id} values={values} />
                    </div>
                  )
                })}
              </div>
            )
            const key = item.group === undefined ? item.id : `${item.group}\u0000${item.id}`
            if (readOnly) return <Fragment key={key}>{row}</Fragment>
            return (
              <ContextMenu key={item.group === undefined ? item.id : `${item.group}\u0000${item.id}`}>
                <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
                <ContextMenuContent>
                  <ContextMenuItem variant="destructive" onSelect={() => deleteRow(doc, item.id)}>
                    {t('database.deleteRow')}
                  </ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            )
          })}
        </div>
      </div>
      <PropertyDialog propId={editing ?? null} open={editing !== undefined} onClose={() => setEditing(undefined)} />
      <AlertDialog open={!!confirmDelete} onOpenChange={(o) => !o && setConfirmDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('database.deleteProp')}</AlertDialogTitle>
            <AlertDialogDescription>{t('database.confirmDeleteProp', { name: confirmDelete?.name ?? '' })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (confirmDelete) deleteProp(doc, confirmDelete.id)
                setConfirmDelete(null)
              }}
            >
              {t('common.delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
