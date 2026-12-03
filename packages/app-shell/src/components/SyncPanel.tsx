import type { Host, RelayInvite, RelayRoom, RelayUser, Role, SyncConfig, SyncStatus } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { Button } from '@share-doc/ui-kit/components/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@share-doc/ui-kit/components/dialog'
import { Input } from '@share-doc/ui-kit/components/input'
import { Label } from '@share-doc/ui-kit/components/label'
import { Tooltip, TooltipContent, TooltipTrigger } from '@share-doc/ui-kit/components/tooltip'
import { AlertTriangle, Cloud, CloudOff, Copy, Eye, Loader2, LogOut, Server, Users, X } from 'lucide-react'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import { useCommand } from '../commands'
import { useHost } from '../host-context'
import { forgetRelay, getRelayHistory, lastRelay, rememberRelay } from '../relay-history'
import { useNav } from '../stores'
import { E2eeSection } from './E2eeSection'
import { RelayBackup } from './RelayBackup'
import { MembersDialog } from './MembersDialog'
import { AuthForm, parseJoinInput, relayApi, useRelayUser } from './RelayAccount'

/** 每個 Host 只訂閱一次同步狀態，所有元件共用（檔案樹的每一項都會用到，不能每項各自訂閱）。 */
const statusStores = new WeakMap<Host, { status: SyncStatus; listeners: Set<() => void> }>()

function statusStore(host: Host) {
  let store = statusStores.get(host)
  if (!store) {
    const s = { status: { state: 'off' } as SyncStatus, listeners: new Set<() => void>() }
    host.onSyncStatus((status) => {
      s.status = status
      for (const l of s.listeners) l()
    })
    statusStores.set(host, s)
    store = s
  }
  return store
}

export function useSyncStatus(): SyncStatus {
  return useSyncStatusSelect((s) => s)
}

/** 只取同步狀態的一部分：選出來的值（用 Object.is 比較）沒變就不重畫，例如連線中、送出中的狀態變化不影響權限。 */
export function useSyncStatusSelect<T>(select: (s: SyncStatus) => T): T {
  const { host } = useHost()
  const store = statusStore(host)
  return useSyncExternalStore(
    (cb) => {
      store.listeners.add(cb)
      return () => store.listeners.delete(cb)
    },
    () => select(store.status),
  )
}

const RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 }

/**
 * 能不能修改：
 * - 不給 docId：檔案樹和工作區層級的操作（新增、改名、搬移頁面）。viewer 和訪客都不行
 * - 給 docId：那份文件（筆記、資料庫、資料列的正文）。工作區角色和單篇權限取高的
 * 沒有同步（或還不知道權限）時都可以。
 */
export function useReadOnly(docId?: string): boolean {
  return useSyncStatusSelect((s) => isReadOnly(s, docId))
}

/** useReadOnly 的判斷（一次要判斷好幾份文件時用）。 */
export function isReadOnly(s: SyncStatus, docId?: string): boolean {
  if (!s.role && !s.guest) return false
  if (docId === undefined) return !!s.guest || s.role === 'viewer'
  const doc = s.docs?.[docId]
  const best = Math.max(s.role ? RANK[s.role] : 0, doc ? RANK[doc] : 0)
  return best < RANK.editor
}

/** 目前打開的頁面只能檢視時，頁面最上面的提示。 */
export function ReadOnlyBanner() {
  const t = useT()
  const current = useNav((s) => s.current)
  if (!useReadOnly(current ?? undefined)) return null
  return (
    <div className="flex shrink-0 items-center gap-2 border-b bg-muted px-4 py-1.5 text-sm text-muted-foreground" role="status" data-testid="read-only-banner">
      <Eye className="size-4" />
      {t('account.readOnly')}
    </div>
  )
}

const ICONS = { off: CloudOff, connecting: Loader2, online: Cloud, offline: CloudOff, error: AlertTriangle } as const

/** 側欄底部的同步狀態；點了打開同步設定。 */
export function SyncIndicator({ workspaceId, workspaceName, compact }: { workspaceId: string; workspaceName: string; compact?: boolean }) {
  const t = useT()
  const status = useSyncStatus()
  const [open, setOpen] = useState(false)
  useCommand('sync', () => setOpen(true))
  const Icon = ICONS[status.state]
  const label = t(`sync.state.${status.state}`)
  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            className={compact ? 'size-7 text-muted-foreground' : 'h-7 gap-1.5 px-2 text-xs text-muted-foreground'}
            onClick={() => setOpen(true)}
            aria-label={`${t('sync.title')}：${label}`}
            data-testid="sync-status"
            data-state={status.state}
            data-role={status.role ?? ''}
          >
            <Icon className={`size-4 ${status.state === 'connecting' ? 'animate-spin' : ''} ${status.state === 'online' ? 'text-emerald-600 dark:text-emerald-400' : ''} ${status.state === 'error' ? 'text-destructive' : ''}`} />
            {!compact && status.state !== 'off' && label}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{status.message ? `${label}：${status.message}` : `${t('sync.title')}：${label}`}</TooltipContent>
      </Tooltip>
      <SyncDialog open={open} onClose={() => setOpen(false)} workspaceId={workspaceId} workspaceName={workspaceName} status={status} />
    </>
  )
}

function SyncDialog({ open, onClose, workspaceId, workspaceName, status }: { open: boolean; onClose: () => void; workspaceId: string; workspaceName: string; status: SyncStatus }) {
  const t = useT()
  const { host } = useHost()
  const [config, setConfig] = useState<SyncConfig | null | undefined>(undefined)
  const [url, setUrl] = useState(lastRelay)
  const [room, setRoom] = useState(workspaceId)
  const [busy, setBusy] = useState(false)
  const [members, setMembers] = useState(false)
  // 要登入的是「已經設定的 Relay」或「正在填的 Relay」
  const relayUrl = config?.url ?? (parseJoinInput(url)?.url ?? null)
  const { user, refresh } = useRelayUser(open ? relayUrl : null)

  useEffect(() => {
    if (!open) return
    setConfig(undefined)
    void host.getSyncConfig().then((c) => {
      setConfig(c)
      setUrl(c?.url ?? lastRelay())
      // 已經在同步的 Relay 也算用過（舊版設定好的同步，這樣別的工作區也選得到）
      if (c) rememberRelay(c.url)
      setRoom(c?.room ?? workspaceId)
    })
  }, [open, host, workspaceId])
  // 同步狀態變成「需要登入」時（登出、token 失效），重新查一次帳號
  useEffect(() => {
    if (status.code === 'auth') refresh()
  }, [status.code, refresh])

  const apply = async (c: SyncConfig | null) => {
    setBusy(true)
    try {
      await host.setSyncConfig(c)
      if (c) {
        rememberRelay(c.url)
        // 第一個連進去的人建立這個工作區：把名稱告訴 Relay（別人加入時從清單看得到）
        void host.relayCall(c.url, 'PATCH', `/api/rooms/${encodeURIComponent(c.room.trim())}`, { name: workspaceName })
      }
      setConfig(c ? { url: c.url.trim(), room: c.room.trim() } : null)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const signedIn = user !== null && user !== undefined
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-md" data-testid="sync-dialog">
        <DialogHeader>
          <DialogTitle>{t('sync.title')}</DialogTitle>
          <DialogDescription>{t('sync.description')}</DialogDescription>
        </DialogHeader>
        {config === undefined ? null : config ? (
          <div className="flex flex-col gap-3 text-sm">
            <Field label={t('sync.url')} value={config.url} />
            <Field label={t('sync.room')} value={config.room} copy testId="sync-room" />
            <p className="text-muted-foreground" data-testid="sync-dialog-state">
              {t(`sync.state.${status.state}`)}
              {status.message ? `：${status.message}` : ''}
            </p>
            {status.role && (
              <p className="text-muted-foreground" data-testid="sync-role">
                {t('sync.role')}：{t(`account.roles.${status.role}`)}
              </p>
            )}
            {signedIn && <AccountLine url={config.url} user={user} onMembers={status.role ? () => setMembers(true) : undefined} onLogout={refresh} />}
            {signedIn && <E2eeSection config={config} status={status} />}
            {signedIn && status.role === 'owner' && <RelayBackup config={config} onMoved={() => void host.getSyncConfig().then(setConfig)} />}
            {status.guest && (
              <p className="text-muted-foreground" data-testid="sync-role">
                {t('sync.role')}：{t('sync.guest')}
              </p>
            )}
            {user === null && <AuthForm url={config.url} onDone={refresh} />}
            <p className="text-xs text-muted-foreground">{t('sync.shareHint')}</p>
            <MembersDialog open={members} onClose={() => setMembers(false)} config={config} me={user ?? null} />
          </div>
        ) : (
          <form
            id="sync-form"
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault()
              void apply({ url, room })
            }}
          >
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="sync-url">{t('sync.url')}</Label>
              <Input id="sync-url" value={url} onChange={(e) => setUrl(e.target.value)} data-testid="sync-url" />
              <RelayPicker value={url} onPick={setUrl} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="sync-room">{t('sync.room')}</Label>
              <Input id="sync-room" value={room} onChange={(e) => setRoom(e.target.value)} data-testid="sync-room-input" />
              <p className="text-xs text-muted-foreground">{t('sync.roomHint')}</p>
            </div>
          </form>
        )}
        {config === null && relayUrl && user === null && (
          <>
            <p className="text-sm text-muted-foreground">{t('sync.loginRequired')}</p>
            <AuthForm url={relayUrl} onDone={refresh} />
          </>
        )}
        {config === null && signedIn && <p className="text-xs text-muted-foreground" data-testid="sync-account">{t('account.signedInAs', { email: user.email })}</p>}
        <p className="text-xs text-muted-foreground">{t('sync.warning')}</p>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            {t('common.close')}
          </Button>
          {config ? (
            <Button type="button" variant="outline" disabled={busy} onClick={() => void apply(null)} data-testid="sync-stop">
              {t('sync.stop')}
            </Button>
          ) : (
            <Button type="submit" form="sync-form" disabled={busy || config === undefined || !signedIn || !url.trim() || !room.trim()} data-testid="sync-start">
              {t('sync.start')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** 已登入的帳號：成員、登出。 */
function AccountLine({ url, user, onMembers, onLogout }: { url: string; user: RelayUser; onMembers?: () => void; onLogout: () => void }) {
  const t = useT()
  const { host } = useHost()
  return (
    <div className="flex items-center gap-2 rounded-md border px-3 py-2">
      <span className="min-w-0 flex-1 truncate" data-testid="sync-account">
        {t('account.signedInAs', { email: user.email })}
      </span>
      {onMembers && (
        <Button size="sm" variant="outline" onClick={onMembers} data-testid="open-members">
          <Users />
          {t('sync.members')}
        </Button>
      )}
      <Button size="sm" variant="ghost" onClick={() => void host.relayLogout(url).then(onLogout)} data-testid="relay-logout">
        <LogOut />
        {t('account.logout')}
      </Button>
    </div>
  )
}

/** 用過的 Relay（同步來源）：點一下填進位址，可以從清單移除。 */
function RelayPicker({ value, onPick }: { value: string; onPick: (url: string) => void }) {
  const t = useT()
  const [list, setList] = useState(getRelayHistory)
  if (list.length === 0) return null
  return (
    <div className="flex flex-col gap-1" data-testid="relay-history">
      <span className="text-xs text-muted-foreground">{t('sync.recentRelays')}</span>
      <ul className="flex max-h-36 flex-col gap-1 overflow-auto" role="listbox" aria-label={t('sync.recentRelays')}>
        {list.map((u) => {
          const selected = u === value.trim()
          return (
            <li key={u} className="group flex items-center gap-1 rounded-md border pr-1 aria-selected:border-primary aria-selected:bg-accent" role="option" aria-selected={selected}>
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-md"
                onClick={() => onPick(u)}
                data-testid="relay-history-item"
              >
                <Server className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate font-mono text-xs">{u}</span>
              </button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t('sync.forgetRelay', { url: u })}
                onClick={() => {
                  forgetRelay(u)
                  setList(getRelayHistory())
                }}
                data-testid="relay-history-forget"
              >
                <X />
              </Button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function Field({ label, value, copy, testId }: { label: string; value: string; copy?: boolean; testId?: string }) {
  const t = useT()
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded bg-muted px-2 py-1 font-mono text-xs" data-testid={testId}>
          {value}
        </code>
        {copy && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('sync.copy')}
            onClick={() => void navigator.clipboard.writeText(value).then(() => toast.success(t('sync.copied')))}
          >
            <Copy />
          </Button>
        )}
      </div>
    </div>
  )
}

/**
 * 「加入 Relay 上的工作區」：建立新的本地工作區，連到 Relay 上的某個工作區。
 * 貼邀請連結：沒帳號就註冊（邀請碼一起送出，註冊完就是成員），有帳號就接受邀請。
 * 填 Relay 位址：登入後從「我能進的工作區」挑一個。
 */
export function JoinDialog({ open, onClose, onJoin }: { open: boolean; onClose: () => void; onJoin: (name: string, config: SyncConfig) => Promise<void> }) {
  const t = useT()
  const { host } = useHost()
  const [input, setInput] = useState(lastRelay)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [invite, setInvite] = useState<RelayInvite | null>(null)
  const [rooms, setRooms] = useState<(RelayRoom & { guest?: boolean })[] | null>(null)
  const [room, setRoom] = useState('')
  const parsed = parseJoinInput(input)
  const { user, refresh } = useRelayUser(open && parsed ? parsed.url : null)

  useEffect(() => {
    if (open) {
      setName('')
      setInput(lastRelay())
      setRoom('')
    }
  }, [open])
  // 邀請連結：顯示是誰邀請加入哪裡
  const code = parsed?.code ?? null
  const url = parsed?.url ?? null
  useEffect(() => {
    setInvite(null)
    if (!url || !code) return
    let alive = true
    void host.relayCall<RelayInvite>(url, 'GET', `/api/invites/${encodeURIComponent(code)}`).then((r) => {
      if (!alive) return
      if (r.ok) {
        setInvite(r.data)
        const suggested = r.data.kind === 'doc' ? r.data.docTitle : r.data.roomName
        if (suggested) setName((n) => n || suggested)
      } else toast.error(r.message)
    })
    return () => {
      alive = false
    }
  }, [host, url, code])
  // 登入後、沒有邀請：列出我能進的工作區
  useEffect(() => {
    setRooms(null)
    if (!url || code || !user) return
    let alive = true
    // 我是成員的工作區，加上有頁面分享給我的（訪客）
    void Promise.all([relayApi<RelayRoom[]>(host, url, 'GET', '/api/rooms'), relayApi<{ id: string; name: string }[]>(host, url, 'GET', '/api/shared')]).then(
      ([own, shared]) => alive && setRooms([...own, ...shared.map((r) => ({ ...r, role: 'viewer' as Role, guest: true }))]),
      (e) => toast.error(e instanceof Error ? e.message : String(e)),
    )
    return () => {
      alive = false
    }
  }, [host, url, code, user])

  const join = async () => {
    if (!url) return
    setBusy(true)
    try {
      let target = rooms?.find((r) => r.id === room) ?? null
      if (code) {
        // 接受邀請（剛用邀請碼註冊的人已經是成員，再接受一次也沒關係：保留比較高的權限）
        const r = await relayApi<{ room: RelayRoom | null }>(host, url, 'POST', `/api/invites/${encodeURIComponent(code)}/accept`)
        target = r.room
        // 端對端加密的分享連結：記下連結金鑰，連上時用它拿那一頁的金鑰
        if (target && parsed?.key) await host.e2eeAddLink(url, target.id, code, parsed.key)
      }
      if (!target) return
      await onJoin(name.trim() || target.name || t('sync.unnamedRoom'), { url, room: target.id })
      rememberRelay(url)
      onClose()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const signedIn = user !== null && user !== undefined
  const canJoin = signedIn && (code ? !!invite?.roomId : !!room)
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-md" data-testid="join-dialog">
        <DialogHeader>
          <DialogTitle>{t('sync.joinTitle')}</DialogTitle>
          <DialogDescription>{t('sync.joinDescription')}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="join-url">{t('sync.joinLink')}</Label>
          <Input id="join-url" autoFocus value={input} onChange={(e) => setInput(e.target.value)} data-testid="join-url" />
          <p className="text-xs text-muted-foreground">{t('sync.joinLinkHint')}</p>
          <RelayPicker value={url ?? ''} onPick={setInput} />
        </div>
        {invite && (
          <p className="text-sm" data-testid="join-invite-info">
            {invite.kind === 'doc'
              ? t('sync.sharedBy', { name: invite.invitedBy, title: invite.docTitle || t('note.titlePlaceholder'), role: invite.role ? t(`account.roles.${invite.role}`) : '' })
              : invite.roomId
              ? t('sync.invitedBy', { name: invite.invitedBy, room: invite.roomName || t('sync.unnamedRoom'), role: invite.role ? t(`account.roles.${invite.role}`) : '' })
              : t('sync.inviteRegister', { name: invite.invitedBy })}
          </p>
        )}
        {url && user === null && <AuthForm url={url} invite={code} onDone={refresh} />}
        {signedIn && <p className="text-xs text-muted-foreground">{t('account.signedInAs', { email: user.email })}</p>}
        {signedIn && !code && rooms && (
          <div className="flex flex-col gap-1.5">
            <span className="text-sm">{t('sync.chooseRoom')}</span>
            {rooms.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('sync.noRooms')}</p>
            ) : (
              <div className="flex max-h-48 flex-col gap-1 overflow-auto" role="radiogroup">
                {rooms.map((r) => (
                  <label key={r.id} className="flex items-center gap-2 rounded-md border px-3 py-2 text-sm has-checked:border-primary" data-testid="join-room-option">
                    <input
                      type="radio"
                      name="join-room"
                      value={r.id}
                      checked={room === r.id}
                      onChange={() => {
                        setRoom(r.id)
                        setName((n) => n || r.name)
                      }}
                    />
                    <span className="min-w-0 flex-1 truncate">{r.name || t('sync.unnamedRoom')}</span>
                    <span className="text-xs text-muted-foreground">{r.guest ? t('sync.guest') : t(`account.roles.${r.role}`)}</span>
                  </label>
                ))}
              </div>
            )}
          </div>
        )}
        {signedIn && (code || rooms?.length) ? (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="join-name">{t('workspace.namePlaceholder')}</Label>
            <Input id="join-name" value={name} onChange={(e) => setName(e.target.value)} data-testid="join-name" />
          </div>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="button" disabled={!canJoin || busy} onClick={() => void join()} data-testid="join-submit">
            {code ? t('sync.acceptInvite') : t('sync.join')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
