import {
  closestCorners, DndContext, KeyboardSensor, PointerSensor, useDroppable, useSensor, useSensors, type DragEndEvent,
} from '@dnd-kit/core'
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import type { ViewResult } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { addRow, moveRow, readRow, setCell, TITLE_PROP, updateView, type ViewDef } from '@share-doc/model'
import { Button } from '@share-doc/ui-kit/components/button'
import { Plus } from 'lucide-react'
import { OptionBadge } from './cells'
import { useDb } from './context'

function Card({ rowId, column, view }: { rowId: string; column: string; view: ViewDef }) {
  const t = useT()
  const { doc, props, computed, openRow } = useDb()
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: rowId, data: { column } })
  const values = readRow(doc, rowId) ?? {}
  const shown = props.filter((p) => p.type !== 'title' && p.id !== view.groupBy && !view.hidden.includes(p.id))
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition, opacity: isDragging ? 0.4 : 1 }}
      className="cursor-grab rounded-lg border bg-card p-2 text-sm shadow-xs hover:bg-muted/40 active:cursor-grabbing"
      data-testid="board-card"
      data-row-id={rowId}
      onClick={() => openRow(rowId)}
      {...attributes}
      {...listeners}
    >
      <div className="font-medium">{String(values[TITLE_PROP] ?? '') || <span className="text-muted-foreground">{t('database.untitled')}</span>}</div>
      <div className="mt-1 flex flex-wrap gap-1">
        {shown.map((p) => {
          const v = values[p.id]
          if (p.type === 'select' || p.type === 'multi_select') {
            const ids = Array.isArray(v) ? (v as string[]) : typeof v === 'string' ? [v] : []
            return ids.map((id) => {
              const o = p.options.find((x) => x.id === id)
              return o ? <OptionBadge key={`${p.id}:${id}`} name={o.name} color={o.color} /> : null
            })
          }
          const c = computed(rowId, p.id)
          const text = c ? c.display : p.type === 'checkbox' ? (v === true ? `✓ ${p.name}` : '') : v === undefined || v === null ? '' : String(v)
          return text ? (
            <span key={p.id} className="text-xs text-muted-foreground" title={p.name}>
              {text}
            </span>
          ) : null
        })}
      </div>
    </div>
  )
}

function Column({ id, label, color, rows, view, onAdd }: { id: string; label: string; color?: string; rows: string[]; view: ViewDef; onAdd: () => void }) {
  const t = useT()
  const { setNodeRef, isOver } = useDroppable({ id: `col:${id}`, data: { column: id } })
  return (
    <div className="flex w-72 shrink-0 flex-col rounded-lg bg-muted/40" data-testid="board-column" data-column={id}>
      <div className="flex items-center gap-2 px-2 py-2 text-sm">
        {color ? <OptionBadge name={label} color={color} /> : <span className="font-medium">{label}</span>}
        <span className="text-xs text-muted-foreground">{rows.length}</span>
      </div>
      <SortableContext id={id} items={rows} strategy={verticalListSortingStrategy}>
        <div ref={setNodeRef} className={`flex min-h-16 flex-col gap-2 px-2 pb-2 ${isOver ? 'bg-primary/5' : ''}`}>
          {rows.map((r) => (
            <Card key={r} rowId={r} column={id} view={view} />
          ))}
        </div>
      </SortableContext>
      <Button variant="ghost" size="sm" className="m-1 justify-start text-muted-foreground" onClick={onAdd} data-testid="board-add">
        <Plus /> {t('database.newRow')}
      </Button>
    </div>
  )
}

export function BoardView({ view, result }: { view: ViewDef; result: ViewResult }) {
  const t = useT()
  const { doc, props, openRow } = useDb()
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )
  const groupProp = view.groupBy ? props.find((p) => p.id === view.groupBy) : undefined
  const candidates = props.filter((p) => p.type === 'select' || p.type === 'checkbox')
  if (!groupProp || !result.groups || !['select', 'checkbox'].includes(groupProp.type)) {
    return (
      <div className="flex flex-col items-start gap-2 p-6 text-sm" data-testid="board-setup">
        <p>{candidates.length ? t('database.boardNeedsGroup') : t('database.noSelectProp')}</p>
        {candidates.length > 0 && (
          <select className="h-8 rounded-md border bg-background px-2" value="" onChange={(e) => updateView(doc, view.id, { groupBy: e.target.value })} data-testid="board-group-select">
            <option value="">{t('database.chooseGroup')}</option>
            {candidates.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        )}
      </div>
    )
  }
  const groups = result.groups
  const valueFor = (key: string): unknown => (groupProp.type === 'checkbox' ? key === 'true' || null : key || null)

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over) return
    const rowId = String(active.id)
    const dest = (over.data.current?.column as string | undefined) ?? String(over.id).replace(/^col:/, '')
    const target = groups.find((g) => g.key === dest)
    if (!target) return
    const list = target.rows.filter((r) => r !== rowId)
    let index = list.length
    if (!String(over.id).startsWith('col:')) {
      const i = list.indexOf(String(over.id))
      if (i >= 0) {
        // 往下拖時放在目標之後，往上拖時放在目標之前
        const from = target.rows.indexOf(rowId)
        index = from >= 0 && from <= i ? i + 1 : i
      }
    }
    doc.transact(() => {
      const src = groups.find((g) => g.rows.includes(rowId))
      if (src?.key !== dest) setCell(doc, rowId, groupProp.id, valueFor(dest))
      if (view.sorts.length === 0) moveRow(doc, rowId, list[index - 1] ?? null, list[index] ?? null)
    })
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto p-3" data-region="db-board" data-testid="board-view">
      <DndContext sensors={sensors} collisionDetection={closestCorners} onDragEnd={onDragEnd}>
        <div className="flex items-start gap-3">
          {groups.map((g) => {
            const label = g.key === '' ? t('database.noValue') : groupProp.type === 'checkbox' ? (g.key === 'true' ? '✓' : '✗') : g.label
            return (
              <Column
                key={g.key}
                id={g.key}
                label={label}
                color={groupProp.options.find((o) => o.id === g.key)?.color}
                rows={g.rows}
                view={view}
                onAdd={() => {
                  const id = addRow(doc, { [groupProp.id]: valueFor(g.key) ?? undefined })
                  openRow(id)
                }}
              />
            )
          })}
        </div>
      </DndContext>
    </div>
  )
}
