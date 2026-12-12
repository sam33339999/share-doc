// 「我的任務」頁：指派給我的資料列（依日期分組，可以直接打勾完成）和正文裡的待辦（`- [ ]`）。
// 「我」是誰見 tasks.ts 的 useMe；規則見 packages/model/src/tasks.ts、docs/architecture.md 4.6。
import { useT } from '@share-doc/i18n'
import type { OpenTask } from '@share-doc/host-api'
import { daysUntil, dueBucket, mentionsAny, setCell, setTaskDone, type DueBucket } from '@share-doc/model'
import { Checkbox } from '@share-doc/ui-kit/components/checkbox'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { ListTodo } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useHost } from '../host-context'
import { useNav } from '../stores'
import { useAssignedRows, useMe, useOpenTasks, useToday, type MyRow } from '../tasks'
import { isReadOnly, useSyncStatus } from './SyncPanel'

const BUCKETS: DueBucket[] = ['overdue', 'today', 'soon', 'later', 'none']

function RowItem({ row, today, onToggle, canEdit }: { row: MyRow; today: string; onToggle: (done: boolean) => void; canEdit: boolean }) {
  const t = useT()
  const openRow = useNav((s) => s.openRow)
  return (
    <li className="flex items-start gap-2 rounded px-2 py-1.5 hover:bg-muted/60" data-testid="my-task-row" data-done={row.done || undefined}>
      {row.doneProp ? (
        <Checkbox
          className="mt-0.5"
          checked={row.done}
          disabled={!canEdit}
          onCheckedChange={(v) => onToggle(v === true)}
          aria-label={t('tasks.markDone')}
          data-testid="my-task-done"
        />
      ) : (
        <span className="mt-0.5 size-4 shrink-0" title={t('tasks.noDoneProp')} />
      )}
      <span className="min-w-0 flex-1">
        <button className={cn('text-left text-sm hover:underline', row.done && 'text-muted-foreground line-through')} onClick={() => openRow(row.dbId, row.rowId)} data-testid="my-task-title">
          {row.title.trim() || t('notifications.untitled')}
        </button>
        <span className="ml-2 text-xs text-muted-foreground">{row.dbTitle.trim() || t('notifications.untitled')}</span>
      </span>
      <span className="flex shrink-0 flex-col items-end gap-0.5">
        {row.dates.map((d) => {
          const days = daysUntil(d.value, today) ?? 0
          return (
            <span key={d.prop} className={cn('text-xs', !row.done && days < 0 ? 'text-destructive' : 'text-muted-foreground')} data-testid="my-task-date">
              {d.name} {d.value.replace('T', ' ')}
            </span>
          )
        })}
      </span>
    </li>
  )
}

function ChecklistItem({ task, onDone, canEdit }: { task: OpenTask; onDone: () => void; canEdit: boolean }) {
  const t = useT()
  const open = useNav((s) => s.open)
  const openRow = useNav((s) => s.openRow)
  return (
    <li className="flex items-start gap-2 rounded px-2 py-1.5 hover:bg-muted/60" data-testid="my-checklist-item">
      <Checkbox className="mt-0.5" checked={false} disabled={!canEdit} onCheckedChange={(v) => v === true && onDone()} aria-label={t('tasks.markDone')} data-testid="my-checklist-done" />
      <span className="min-w-0 flex-1 text-sm" data-testid="my-checklist-text">{task.text}</span>
      <button className="shrink-0 text-xs text-muted-foreground hover:underline" onClick={() => (task.dbId ? openRow(task.dbId, task.id) : open(task.id))} data-testid="my-checklist-page">
        {task.title.trim() || t('notifications.untitled')}
      </button>
    </li>
  )
}

export function MyTasksPage() {
  const t = useT()
  const { registry } = useHost()
  const me = useMe()
  const today = useToday()
  const status = useSyncStatus()
  const canEdit = (docId: string) => !isReadOnly(status, docId)
  const { rows, docs } = useAssignedRows(me.personIds)
  const { tasks, refresh } = useOpenTasks()
  const [showDone, setShowDone] = useState(false)
  const [allChecklist, setAllChecklist] = useState(false)
  // 打完勾，等它從清單消失前先藏起來（索引要等修改送進 Rust 才更新）
  const [hidden, setHidden] = useState<Set<string>>(new Set())
  useEffect(() => setHidden(new Set()), [tasks])

  const groups = useMemo(() => {
    const out = new Map<DueBucket | 'done', MyRow[]>()
    for (const r of rows) {
      const k = r.done ? 'done' : dueBucket(r, today)
      out.set(k, [...(out.get(k) ?? []), r])
    }
    // 同一組裡依最早的日期，沒有日期的照原本的順序
    const first = (r: MyRow) => r.dates.map((d) => d.value).sort()[0] ?? '￿'
    for (const list of out.values()) list.sort((a, b) => (first(a) < first(b) ? -1 : first(a) > first(b) ? 1 : 0))
    return out
  }, [rows, today])

  const mineOnly = !allChecklist && me.names.length > 0
  const checklist = (tasks ?? []).filter((x) => !hidden.has(`${x.id}\n${x.line}`) && (!mineOnly || mentionsAny(x.text, me.names)))

  const toggleRow = (r: MyRow, done: boolean) => {
    const doc = docs.get(r.dbId)
    if (doc && r.doneProp) setCell(doc, r.rowId, r.doneProp, done || null)
  }
  const checkOff = async (task: OpenTask) => {
    setHidden((h) => new Set(h).add(`${task.id}\n${task.line}`))
    const doc = await registry.acquire(task.id)
    try {
      setTaskDone(doc.getText('body'), task.line, true)
      await registry.flush()
    } finally {
      registry.release(task.id)
    }
    refresh()
  }

  const open = rows.filter((r) => !r.done).length
  return (
    <div className="h-full overflow-auto" data-region="my-tasks" data-testid="my-tasks-page">
      <div className="mx-auto flex max-w-[820px] flex-col gap-6 px-8 py-8 max-md:px-4 max-md:py-5">
        <div className="flex flex-wrap items-center gap-3">
          <ListTodo className="size-6 text-muted-foreground" />
          <h1 className="flex-1 text-2xl font-semibold">{t('tasks.title')}</h1>
          <label className="flex items-center gap-2 text-sm text-muted-foreground">
            {t('tasks.iAm')}
            <select
              className="rounded border bg-background px-2 py-1 text-sm text-foreground"
              value={me.chosen}
              onChange={(e) => me.choose(e.target.value || null)}
              data-testid="my-tasks-me"
            >
              <option value="">{t('tasks.nobody')}</option>
              {me.people.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        </div>

        <section className="flex flex-col gap-3" data-testid="my-tasks-rows">
          <h2 className="text-sm font-medium">
            {t('tasks.assigned')} <span className="text-muted-foreground">{open}</span>
          </h2>
          {me.personIds.size === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="my-tasks-hint">{t('tasks.pickMe')}</p>
          ) : rows.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="my-tasks-empty">{t('tasks.noneAssigned')}</p>
          ) : (
            <>
              {BUCKETS.filter((b) => groups.get(b)?.length).map((b) => (
                <div key={b} data-testid={`my-tasks-${b}`}>
                  <h3 className={cn('mb-1 text-xs font-medium', b === 'overdue' ? 'text-destructive' : 'text-muted-foreground')}>{t(`tasks.bucket.${b}`)}</h3>
                  <ul>
                    {groups.get(b)!.map((r) => (
                      <RowItem key={r.rowId} row={r} today={today} onToggle={(d) => toggleRow(r, d)} canEdit={canEdit(r.dbId)} />
                    ))}
                  </ul>
                </div>
              ))}
              {!!groups.get('done')?.length && (
                <div data-testid="my-tasks-done">
                  <button className="mb-1 text-xs text-muted-foreground hover:text-foreground" onClick={() => setShowDone((v) => !v)} data-testid="my-tasks-show-done">
                    {t(showDone ? 'tasks.hideDone' : 'tasks.showDone', { count: groups.get('done')!.length })}
                  </button>
                  {showDone && (
                    <ul>
                      {groups.get('done')!.map((r) => (
                        <RowItem key={r.rowId} row={r} today={today} onToggle={(d) => toggleRow(r, d)} canEdit={canEdit(r.dbId)} />
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </>
          )}
        </section>

        <section className="flex flex-col gap-2" data-testid="my-tasks-checklist">
          <div className="flex items-center gap-3">
            <h2 className="flex-1 text-sm font-medium">
              {t('tasks.checklist')} <span className="text-muted-foreground">{tasks ? checklist.length : ''}</span>
            </h2>
            {me.names.length > 0 && (
              <div className="flex rounded border text-xs" role="group">
                <button className={cn('px-2 py-0.5', !allChecklist && 'bg-muted font-medium')} onClick={() => setAllChecklist(false)} data-testid="my-checklist-mine">
                  {t('tasks.mentioningMe')}
                </button>
                <button className={cn('px-2 py-0.5', allChecklist && 'bg-muted font-medium')} onClick={() => setAllChecklist(true)} data-testid="my-checklist-all">
                  {t('tasks.allOpen')}
                </button>
              </div>
            )}
          </div>
          {tasks === null ? (
            <p className="text-sm text-muted-foreground">{t('app.loading')}</p>
          ) : checklist.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="my-checklist-empty">{t(mineOnly ? 'tasks.noChecklistMine' : 'tasks.noChecklist')}</p>
          ) : (
            <ul>
              {checklist.map((x, i) => (
                <ChecklistItem key={`${x.id}:${i}:${x.line}`} task={x} onDone={() => void checkOff(x)} canEdit={canEdit(x.dbId ?? x.id)} />
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  )
}
