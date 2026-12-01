import {
  DndContext, KeyboardSensor, pointerWithin, PointerSensor, rectIntersection, useDraggable, useDroppable, useSensor, useSensors,
  type CollisionDetection, type DragEndEvent,
} from '@dnd-kit/core'
import type { ViewResult } from '@share-doc/host-api'
import { i18next, useT } from '@share-doc/i18n'
import { addProp, addRow, dayKey, monthGrid, readRow, setCell, shiftMonth, TITLE_PROP, todayKey, updateView, type ViewDef } from '@share-doc/model'
import { Button } from '@share-doc/ui-kit/components/button'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { ChevronLeft, ChevronRight, Plus } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useDb } from './context'

/** 放在游標所在的那一格（卡片跨在兩格之間時不會放錯）；用鍵盤拖曳時沒有游標，改用重疊面積。 */
const dropUnderPointer: CollisionDetection = (args) => {
  const hits = pointerWithin(args)
  return hits.length ? hits : rectIntersection(args)
}

const monthKeyStore = (viewId: string) => `sd:calendar-month:${viewId}`

function initialMonth(viewId: string) {
  const saved = localStorage.getItem(monthKeyStore(viewId))
  const m = saved && /^(\d{4})-(\d{2})$/.exec(saved)
  if (m) return { year: +m[1]!, month: +m[2]! }
  const now = new Date()
  return { year: now.getFullYear(), month: now.getMonth() + 1 }
}

/** 日期欄位原本帶時間的話（2026-11-30T09:00），換日期時保留時間。 */
function moveDate(old: unknown, day: string): string {
  const time = typeof old === 'string' ? old.slice(10) : ''
  return day + (time.startsWith('T') ? time : '')
}

function EventCard({ rowId, title }: { rowId: string; title: string }) {
  const t = useT()
  const { openRow, readOnly } = useDb()
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({ id: rowId, data: { rowId }, disabled: readOnly })
  return (
    <div
      ref={setNodeRef}
      style={transform ? { transform: `translate(${transform.x}px, ${transform.y}px)`, zIndex: 10, position: 'relative' } : undefined}
      className={cn(
        'cursor-grab truncate rounded border bg-card px-1.5 py-0.5 text-xs shadow-xs hover:bg-muted/60 active:cursor-grabbing',
        isDragging && 'opacity-60 shadow-md',
      )}
      onClick={(e) => {
        e.stopPropagation()
        openRow(rowId)
      }}
      data-testid="calendar-event"
      data-row-id={rowId}
      data-dragging={isDragging || undefined}
      title={title}
      {...attributes}
      {...listeners}
    >
      {title || <span className="text-muted-foreground">{t('database.untitled')}</span>}
    </div>
  )
}

function DayCell({ day, inMonth, today, rows, onAdd }: { day: string; inMonth: boolean; today: boolean; rows: { id: string; title: string }[]; onAdd?: () => void }) {
  const t = useT()
  const { setNodeRef, isOver } = useDroppable({ id: `day:${day}`, data: { day } })
  return (
    <div
      ref={setNodeRef}
      className={cn('group/day flex min-h-24 min-w-0 flex-col gap-1 border-r border-b p-1', !inMonth && 'bg-muted/30 text-muted-foreground', isOver && 'bg-primary/10')}
      data-testid="calendar-day"
      data-day={day}
    >
      <div className="flex items-center justify-between">
        <span className={cn('flex size-6 items-center justify-center rounded-full text-xs tabular-nums', today && 'bg-primary font-semibold text-primary-foreground')}>
          {Number(day.slice(8))}
        </span>
        {onAdd && (
          <button
            type="button"
            className="rounded p-0.5 text-muted-foreground opacity-30 group-hover/day:opacity-100 hover:bg-muted focus-visible:opacity-100"
            aria-label={t('database.calendarAdd', { day })}
            onClick={onAdd}
            data-testid="calendar-add"
          >
            <Plus className="size-3.5" />
          </button>
        )}
      </div>
      {rows.map((r) => (
        <EventCard key={r.id} rowId={r.id} title={r.title} />
      ))}
    </div>
  )
}

export function CalendarView({ view, result }: { view: ViewDef; result: ViewResult }) {
  const t = useT()
  const { doc, props, openRow, readOnly } = useDb()
  const [{ year, month }, setMonth] = useState(() => initialMonth(view.id))
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }), useSensor(KeyboardSensor))
  const dateProps = props.filter((p) => p.type === 'date')
  const dateProp = dateProps.find((p) => p.id === view.dateProp)

  const go = (next: { year: number; month: number }) => {
    setMonth(next)
    localStorage.setItem(monthKeyStore(view.id), `${next.year}-${String(next.month).padStart(2, '0')}`)
  }

  // 依照檢視的篩選、排序結果，把每一列放進它的日期
  const { byDay, undated } = useMemo(() => {
    const byDay = new Map<string, { id: string; title: string }[]>()
    const undated: { id: string; title: string }[] = []
    if (!dateProp) return { byDay, undated }
    for (const id of result.rows) {
      const values = readRow(doc, id)
      const item = { id, title: String(values?.[TITLE_PROP] ?? '') }
      const day = dayKey(values?.[dateProp.id])
      if (!day) undated.push(item)
      else byDay.set(day, [...(byDay.get(day) ?? []), item])
    }
    return { byDay, undated }
    // result 變了（任何修改都會重新查詢）就重算
  }, [doc, result, dateProp])

  if (!dateProp) {
    return (
      <div className="flex flex-col items-start gap-2 p-6 text-sm" data-testid="calendar-setup">
        <p>{dateProps.length ? t('database.calendarNeedsDate') : t('database.noDateProp')}</p>
        {dateProps.length === 0 && !readOnly && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              const id = addProp(doc, { name: t('database.types.date'), type: 'date' })
              updateView(doc, view.id, { dateProp: id })
            }}
            data-testid="calendar-add-date-prop"
          >
            <Plus /> {t('database.addDateProp')}
          </Button>
        )}
        {dateProps.length > 0 && !readOnly && (
          <select
            className="h-8 rounded-md border bg-background px-2"
            value=""
            onChange={(e) => updateView(doc, view.id, { dateProp: e.target.value })}
            data-testid="calendar-date-select"
          >
            <option value="">{t('database.chooseDateProp')}</option>
            {dateProps.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        )}
      </div>
    )
  }

  const lang = i18next.language || 'zh-TW'
  const weekStart = lang.startsWith('zh') || lang.startsWith('en-US') || lang === 'en' ? 0 : 1
  const days = monthGrid(year, month, weekStart)
  const prefix = `${year}-${String(month).padStart(2, '0')}`
  const today = todayKey()
  const title = new Intl.DateTimeFormat(lang, { year: 'numeric', month: 'long' }).format(new Date(year, month - 1, 1))
  const weekdays = days.slice(0, 7).map((d) => new Intl.DateTimeFormat(lang, { weekday: 'short', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`)))

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    const rowId = (active.data.current as { rowId?: string } | undefined)?.rowId
    const day = (over?.data.current as { day?: string } | undefined)?.day
    if (!rowId || !day || readOnly) return
    const old = readRow(doc, rowId)?.[dateProp.id]
    if (dayKey(old) !== day) setCell(doc, rowId, dateProp.id, moveDate(old, day))
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto p-3" data-region="db-calendar" data-testid="calendar-view">
      <div className="mb-2 flex items-center gap-2">
        <h3 className="min-w-32 text-base font-semibold" data-testid="calendar-title" data-month={prefix}>
          {title}
        </h3>
        <Button variant="ghost" size="icon-sm" aria-label={t('database.prevMonth')} onClick={() => go(shiftMonth(year, month, -1))} data-testid="calendar-prev">
          <ChevronLeft />
        </Button>
        <Button variant="outline" size="sm" onClick={() => go({ year: +today.slice(0, 4), month: +today.slice(5, 7) })} data-testid="calendar-today">
          {t('database.today')}
        </Button>
        <Button variant="ghost" size="icon-sm" aria-label={t('database.nextMonth')} onClick={() => go(shiftMonth(year, month, 1))} data-testid="calendar-next">
          <ChevronRight />
        </Button>
        <span className="ml-auto text-xs text-muted-foreground">{dateProp.name}</span>
      </div>
      <DndContext sensors={sensors} collisionDetection={dropUnderPointer} onDragEnd={onDragEnd}>
        {/* 沒有日期的列：可以拖進日曆 */}
        {undated.length > 0 && (
          <div className="mb-3" data-testid="calendar-undated">
            <p className="mb-1 text-xs text-muted-foreground">{t('database.noDate', { count: undated.length })}</p>
            <div className="flex flex-wrap gap-1">
              {undated.map((r) => (
                <EventCard key={r.id} rowId={r.id} title={r.title} />
              ))}
            </div>
          </div>
        )}
        <div className="grid grid-cols-7 border-t border-l text-sm">
          {weekdays.map((w) => (
            <div key={w} className="border-r border-b bg-muted/40 px-2 py-1 text-xs text-muted-foreground">
              {w}
            </div>
          ))}
          {days.map((d) => (
            <DayCell
              key={d}
              day={d}
              inMonth={d.startsWith(prefix)}
              today={d === today}
              rows={byDay.get(d) ?? []}
              onAdd={readOnly ? undefined : () => openRow(addRow(doc, { [dateProp.id]: d }))}
            />
          ))}
        </div>
      </DndContext>
    </div>
  )
}
