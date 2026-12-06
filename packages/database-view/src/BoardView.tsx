import {
  closestCorners, DndContext, KeyboardSensor, PointerSensor, useDroppable, useSensor, useSensors, type DragEndEvent,
} from '@dnd-kit/core'
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import type { ViewResult } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import {
  addRow, BOARD_GROUP_TYPES, fileEntries, personIds, boardColumnValue, boardMoveValue, isSingleValue, moveRow, readRow, selectedOptionIds, setCell, TITLE_PROP,
  updateView, type ViewDef,
} from '@share-doc/model'
import { Button } from '@share-doc/ui-kit/components/button'
import { Paperclip, Plus } from 'lucide-react'
import { OptionBadge } from './cells'
import { ImageThumbs } from './files'
import { PersonBadge } from './people'
import { useDb } from './context'

/** 用多個值的欄位分組時（multi_select、不限筆數的 relation），同一列會出現在好幾欄，所以拖曳用的 id 要帶上欄位 key。 */
const itemId = (column: string, rowId: string) => `${column}\u0000${rowId}`

type ItemData = { column: string; rowId?: string }

function Card({ rowId, column, view, multi }: { rowId: string; column: string; view: ViewDef; multi: boolean }) {
  const t = useT()
  const { doc, props, computed, openRow, people, readOnly } = useDb()
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: itemId(column, rowId),
    data: { column, rowId } satisfies ItemData,
    disabled: readOnly,
  })
  const values = readRow(doc, rowId) ?? {}
  // 單一值分組時欄名就是值，卡片上不用再顯示；多個值分組時顯示這一欄以外的其他值
  const shown = props.filter((p) => p.type !== 'title' && (multi || p.id !== view.groupBy) && !view.hidden.includes(p.id))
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
            return selectedOptionIds(p, v).map((id) => {
              if (p.id === view.groupBy && id === column) return null
              const o = p.options.find((x) => x.id === id)!
              return <OptionBadge key={`${p.id}:${id}`} name={o.name} color={o.color} />
            })
          }
          if (p.type === 'person') {
            return personIds(v, people)
              .filter((id) => !(p.id === view.groupBy && id === column))
              .map((id) => <PersonBadge key={`${p.id}:${id}`} person={people.find((x) => x.id === id)!} />)
          }
          if (p.type === 'image') {
            return fileEntries(v).length ? <ImageThumbs key={p.id} value={v} /> : null
          }
          if (p.type === 'file') {
            const n = fileEntries(v).length
            return n ? (
              <span key={p.id} className="inline-flex items-center gap-0.5 text-xs text-muted-foreground" title={p.name}>
                <Paperclip className="size-3" />
                {n}
              </span>
            ) : null
          }
          const c = computed(rowId, p.id)
          if (p.type === 'relation' && p.id === view.groupBy) {
            const others = (c?.links ?? []).filter((l) => l.id !== column).map((l) => l.title || t('database.untitled'))
            return others.length ? (
              <span key={p.id} className="text-xs text-muted-foreground" title={p.name}>
                {others.join(', ')}
              </span>
            ) : null
          }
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

function Column({ id, label, color, rows, view, multi, onAdd }: {
  id: string
  label: string
  color?: string
  rows: string[]
  view: ViewDef
  multi: boolean
  /** 沒有 = 只能檢視，不顯示新增。 */
  onAdd?: () => void
}) {
  const t = useT()
  const { setNodeRef, isOver } = useDroppable({ id: `col:${id}`, data: { column: id } satisfies ItemData })
  return (
    <div className="flex w-72 shrink-0 flex-col rounded-lg bg-muted/40" data-testid="board-column" data-column={id}>
      <div className="flex items-center gap-2 px-2 py-2 text-sm" data-testid="board-column-label">
        {color ? <OptionBadge name={label} color={color} /> : <span className="font-medium">{label}</span>}
        <span className="text-xs text-muted-foreground">{rows.length}</span>
      </div>
      <SortableContext id={id} items={rows.map((r) => itemId(id, r))} strategy={verticalListSortingStrategy}>
        <div ref={setNodeRef} className={`flex min-h-16 flex-col gap-2 px-2 pb-2 ${isOver ? 'bg-primary/5' : ''}`}>
          {rows.map((r) => (
            <Card key={r} rowId={r} column={id} view={view} multi={multi} />
          ))}
        </div>
      </SortableContext>
      {onAdd && (
        <Button variant="ghost" size="sm" className="m-1 justify-start text-muted-foreground" onClick={onAdd} data-testid="board-add">
          <Plus /> {t('database.newRow')}
        </Button>
      )}
    </div>
  )
}

export function BoardView({ view, result }: { view: ViewDef; result: ViewResult }) {
  const t = useT()
  const { doc, props, openRow, readOnly } = useDb()
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )
  const groupProp = view.groupBy ? props.find((p) => p.id === view.groupBy) : undefined
  const candidates = props.filter((p) => BOARD_GROUP_TYPES.includes(p.type))
  if (!groupProp || !result.groups || !BOARD_GROUP_TYPES.includes(groupProp.type)) {
    return (
      <div className="flex flex-col items-start gap-2 p-6 text-sm" data-testid="board-setup">
        <p>{candidates.length ? t('database.boardNeedsGroup') : t('database.noSelectProp')}</p>
        {candidates.length > 0 && !readOnly && (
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
  const multi = groupProp.type !== 'checkbox' && !isSingleValue(groupProp)
  // relation 分組時每一欄就是目標資料庫的一列；拿來判斷儲存格裡的連結是否還存在
  const exists = (id: string) => groups.some((g) => g.key === id)

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (readOnly) return
    const a = active.data.current as ItemData | undefined
    const o = over?.data.current as ItemData | undefined
    if (!a?.rowId || !o) return
    const { rowId, column: src } = a
    const dest = o.column
    const target = groups.find((g) => g.key === dest)
    if (!target) return
    const list = target.rows.filter((r) => r !== rowId)
    let index = list.length
    if (o.rowId) {
      const i = list.indexOf(o.rowId)
      if (i >= 0) {
        // 往下拖時放在目標之後，往上拖時放在目標之前
        const from = target.rows.indexOf(rowId)
        index = from >= 0 && from <= i ? i + 1 : i
      }
    }
    doc.transact(() => {
      if (src !== dest) setCell(doc, rowId, groupProp.id, boardMoveValue(groupProp, readRow(doc, rowId)?.[groupProp.id], src, dest, exists))
      if (view.sorts.length === 0) moveRow(doc, rowId, list[index - 1] ?? null, list[index] ?? null)
    })
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto p-3" data-region="db-board" data-testid="board-view">
      <DndContext sensors={sensors} collisionDetection={closestCorners} onDragEnd={onDragEnd}>
        <div className="flex items-start gap-3">
          {groups.map((g) => {
            const label =
              g.key === '' ? t('database.noValue')
              : groupProp.type === 'checkbox' ? (g.key === 'true' ? '✓' : '✗')
              : g.label || t('database.untitled')
            return (
              <Column
                key={g.key}
                id={g.key}
                label={label}
                color={groupProp.options.find((o) => o.id === g.key)?.color}
                rows={g.rows}
                view={view}
                multi={multi}
                onAdd={
                  readOnly
                    ? undefined
                    : () => {
                        const id = addRow(doc, { [groupProp.id]: boardColumnValue(groupProp.type, g.key) })
                        openRow(id)
                      }
                }
              />
            )
          })}
        </div>
      </DndContext>
    </div>
  )
}
