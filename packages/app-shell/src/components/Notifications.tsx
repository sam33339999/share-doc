// 通知：側欄的按鈕和未讀數量，點開是收件匣。點一則打開那一頁和那個討論串（標成已讀）。
// 通知存在 Workspace Doc（model/activity.ts），只有登入 Relay、有帳號的人才有。設計見 docs/architecture.md 4.5。
import { useT } from '@share-doc/i18n'
import { markRead, notificationsFor, pruneActivity, type Notification } from '@share-doc/model'
import { Button } from '@share-doc/ui-kit/components/button'
import { Popover, PopoverContent, PopoverTrigger } from '@share-doc/ui-kit/components/popover'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { AtSign, Bell, MessageSquare } from 'lucide-react'
import { useEffect, useState } from 'react'
import type * as Y from 'yjs'
import { useCommentsUi } from '../comments'
import { useRelayAccount } from '../presence'
import { useNav } from '../stores'
import { useWorkspace } from '../workspace-context'
import { useReadOnly } from './SyncPanel'

/** 某個人的通知，Workspace Doc 改了就重讀。 */
function useNotifications(ws: Y.Doc, userId: string): Notification[] {
  const [list, setList] = useState<Notification[]>(() => notificationsFor(ws, userId))
  useEffect(() => {
    const update = () => setList(notificationsFor(ws, userId))
    update()
    const a = ws.getArray('activity')
    const r = ws.getMap('activityRead')
    a.observe(update)
    r.observeDeep(update)
    return () => {
      a.unobserve(update)
      r.unobserveDeep(update)
    }
  }, [ws, userId])
  return list
}

const time = (at: number) => new Date(at).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

/** 側欄的通知按鈕。沒有帳號（沒同步到 Relay）時不顯示。`compact`：收起來的側欄。 */
export function NotificationsButton({ compact = false }: { compact?: boolean }) {
  const t = useT()
  const account = useRelayAccount()
  const { doc: ws, tree } = useWorkspace()
  const readOnly = useReadOnly()
  const open = useNav((s) => s.open)
  const openRow = useNav((s) => s.openRow)
  const focusThread = useCommentsUi((s) => s.focusThread)
  const [show, setShow] = useState(false)
  const list = useNotifications(ws, account?.id ?? '')
  const unread = list.filter((n) => !n.read).length

  // 打開工作區時清掉舊的通知（只能檢視的人寫不進去）
  useEffect(() => {
    if (!readOnly) pruneActivity(ws)
  }, [ws, readOnly])

  if (!account) return null
  const go = (n: Notification) => {
    markRead(ws, account.id, [n.id])
    setShow(false)
    if (n.dbId) openRow(n.dbId, n.docId)
    else open(n.docId)
    focusThread(n.docId, n.threadId)
  }
  const pageTitle = (n: Notification) => (n.dbId ? n.page : tree.get(n.docId)?.title.trim()) || n.page || t('notifications.untitled')

  return (
    <Popover open={show} onOpenChange={setShow}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="relative size-7 text-muted-foreground"
          aria-label={unread ? t('notifications.titleUnread', { count: unread }) : t('notifications.title')}
          title={t('notifications.title')}
          data-testid="notifications-button"
        >
          <Bell className="size-4" />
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
      <PopoverContent side={compact ? 'right' : 'bottom'} align="start" className="w-80 p-0" data-testid="notifications-panel">
        <div className="flex items-center gap-2 border-b px-3 py-2">
          <span className="flex-1 text-sm font-medium">{t('notifications.title')}</span>
          {unread > 0 && (
            <button className="text-xs text-muted-foreground hover:text-foreground" onClick={() => markRead(ws, account.id)} data-testid="notifications-read-all">
              {t('notifications.readAll')}
            </button>
          )}
        </div>
        <div className="max-h-96 overflow-auto">
          {list.length === 0 && <p className="px-3 py-6 text-center text-sm text-muted-foreground" data-testid="notifications-empty">{t('notifications.empty')}</p>}
          {list.map((n) => {
            const Icon = n.reason === 'mention' ? AtSign : MessageSquare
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
                  <span className="block text-xs">
                    {t(n.reason === 'mention' ? 'notifications.mention' : 'notifications.reply', { name: n.author.name, page: pageTitle(n) })}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground" data-testid="notification-excerpt">{n.excerpt}</span>
                  <span className="block text-[11px] text-muted-foreground">{time(n.at)}</span>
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
