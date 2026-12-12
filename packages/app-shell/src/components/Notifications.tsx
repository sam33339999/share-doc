// 通知：側欄的按鈕和未讀數量，點開是收件匣。點一則打開那一頁和那個討論串（標成已讀）。
// 留言、指派的通知存在 Workspace Doc（model/activity.ts），只有登入 Relay、有帳號的人才收得到；
// 日期提醒是這台裝置自己算的（model/tasks.ts），沒有帳號、在「我的任務」選了自己是誰也有。設計見 docs/architecture.md 4.5、4.6。
import { useT } from '@share-doc/i18n'
import { daysUntil, markRead, notificationsFor, pruneActivity, type ActivityEntry, type Notification } from '@share-doc/model'
import { Button } from '@share-doc/ui-kit/components/button'
import { Popover, PopoverContent, PopoverTrigger } from '@share-doc/ui-kit/components/popover'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { AtSign, Bell, CalendarClock, MessageSquare, UserPlus } from 'lucide-react'
import { useEffect, useState } from 'react'
import type * as Y from 'yjs'
import { useCommand } from '../commands'
import { useCommentsUi } from '../comments'
import { useNav } from '../stores'
import { useDueReminders, useMe, useToday } from '../tasks'
import { useWorkspace } from '../workspace-context'
import { useReadOnly } from './SyncPanel'

/** 某個人的通知（加上自己算的日期提醒），Workspace Doc 改了就重讀。 */
function useNotifications(ws: Y.Doc, userId: string, derived: ActivityEntry[]): Notification[] {
  const [list, setList] = useState<Notification[]>(() => notificationsFor(ws, userId, derived))
  useEffect(() => {
    const update = () => setList(notificationsFor(ws, userId, derived))
    update()
    const a = ws.getArray('activity')
    const r = ws.getMap('activityRead')
    a.observe(update)
    r.observeDeep(update)
    return () => {
      a.unobserve(update)
      r.unobserveDeep(update)
    }
  }, [ws, userId, derived])
  return list
}

const ICON = { mention: AtSign, reply: MessageSquare, assign: UserPlus, due: CalendarClock } as const

const time = (at: number) => new Date(at).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

/**
 * 側欄底部（設定旁邊）的通知按鈕。沒有帳號（沒同步到 Relay）時不顯示。`compact`：收起來的側欄。
 * 手機版面放在頁面頂端那一列：`side="bottom"`（清單往下打開）、`large`（按鈕大一點，手指好按）。
 */
export function NotificationsButton({ compact = false, side, large = false }: { compact?: boolean; side?: 'bottom'; large?: boolean }) {
  const t = useT()
  const me = useMe()
  const today = useToday()
  const { doc: ws, tree } = useWorkspace()
  const readOnly = useReadOnly()
  const open = useNav((s) => s.open)
  const openRow = useNav((s) => s.openRow)
  const focusThread = useCommentsUi((s) => s.focusThread)
  const [show, setShow] = useState(false)
  const due = useDueReminders(me)
  const list = useNotifications(ws, me.userId, due)
  const unread = list.filter((n) => !n.read).length

  useCommand('notifications', !!me.userId && (() => setShow(true)))

  // 打開工作區時清掉舊的通知（只能檢視的人寫不進去）
  useEffect(() => {
    if (!readOnly) pruneActivity(ws)
  }, [ws, readOnly])

  if (!me.userId) return null
  const go = (n: Notification) => {
    if (!readOnly) markRead(ws, me.userId, [n.id])
    setShow(false)
    if (n.dbId) openRow(n.dbId, n.docId)
    else open(n.docId)
    if (n.threadId) focusThread(n.docId, n.threadId)
  }
  const pageTitle = (n: Notification) => {
    const title = (n.dbId ? n.page : tree.get(n.docId)?.title.trim()) || n.page
    // 資料列還沒有標題：「資料庫/」
    return !title ? t('notifications.untitled') : title.endsWith('/') ? `${title}${t('notifications.untitled')}` : title
  }
  const message = (n: Notification) => {
    const page = pageTitle(n)
    if (n.reason === 'assign') return t('notifications.assign', { name: n.author.name, page, prop: n.prop ?? '' })
    if (n.reason === 'due') {
      const days = daysUntil(n.due ?? '', today) ?? 0
      return days > 0 ? t('notifications.dueTomorrow', { page, prop: n.prop ?? '' })
        : days === 0 ? t('notifications.dueToday', { page, prop: n.prop ?? '' })
        : t('notifications.overdue', { page, prop: n.prop ?? '', count: -days })
    }
    return t(n.reason === 'mention' ? 'notifications.mention' : 'notifications.reply', { name: n.author.name, page })
  }

  return (
    <Popover open={show} onOpenChange={setShow}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size={large ? 'icon-lg' : 'icon-sm'}
          className="relative"
          aria-label={unread ? t('notifications.titleUnread', { count: unread }) : t('notifications.title')}
          title={t('notifications.title')}
          data-testid="notifications-button"
        >
          <Bell className={large ? 'size-5' : 'size-4'} />
          {unread > 0 && (
            <span
              className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-semibold text-primary-foreground"
              data-testid="notifications-unread"
            >
              {unread > 99 ? '99+' : unread}
            </span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent side={side ?? (compact ? 'right' : 'top')} align={side ? 'end' : 'start'} className="w-80 max-w-[calc(100vw-1rem)] p-0" data-testid="notifications-panel">
        <div className="flex items-center gap-2 border-b px-3 py-2">
          <span className="flex-1 text-sm font-medium">{t('notifications.title')}</span>
          {unread > 0 && (
            <button
              className="text-xs text-muted-foreground hover:text-foreground"
              onClick={() => markRead(ws, me.userId, list.filter((n) => !n.read).map((n) => n.id))}
              data-testid="notifications-read-all"
            >
              {t('notifications.readAll')}
            </button>
          )}
        </div>
        <div className="max-h-96 overflow-auto">
          {list.length === 0 && <p className="px-3 py-6 text-center text-sm text-muted-foreground" data-testid="notifications-empty">{t('notifications.empty')}</p>}
          {list.map((n) => {
            const Icon = ICON[n.reason]
            return (
              <button
                key={n.id}
                className={cn('flex w-full gap-2 border-b px-3 py-2 text-left last:border-b-0 hover:bg-muted', !n.read && 'bg-primary/5')}
                onClick={() => go(n)}
                data-testid="notification"
                data-read={n.read || undefined}
                data-reason={n.reason}
              >
                <Icon className={cn('mt-0.5 size-3.5 shrink-0', n.read ? 'text-muted-foreground' : 'text-primary')} />
                <span className="min-w-0 flex-1">
                  <span className="block text-xs">{message(n)}</span>
                  {n.excerpt && <span className="block truncate text-xs text-muted-foreground" data-testid="notification-excerpt">{n.excerpt}</span>}
                  <span className="block text-[11px] text-muted-foreground">{n.reason === 'due' ? n.due?.replace('T', ' ') : time(n.at)}</span>
                </span>
                {!n.read && <span className="mt-1.5 size-2 shrink-0 rounded-full bg-primary" aria-hidden />}
              </button>
            )
          })}
        </div>
      </PopoverContent>
    </Popover>
  )
}
