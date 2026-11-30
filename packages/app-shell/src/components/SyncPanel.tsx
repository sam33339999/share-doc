import type { SyncConfig, SyncStatus } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { Button } from '@share-doc/ui-kit/components/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@share-doc/ui-kit/components/dialog'
import { Input } from '@share-doc/ui-kit/components/input'
import { Label } from '@share-doc/ui-kit/components/label'
import { Tooltip, TooltipContent, TooltipTrigger } from '@share-doc/ui-kit/components/tooltip'
import { AlertTriangle, Cloud, CloudOff, Copy, Loader2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { useHost } from '../host-context'

const LAST_URL_KEY = 'sd:last-relay-url'
export const DEFAULT_RELAY_URL = 'ws://127.0.0.1:8787/sync'
const lastUrl = () => localStorage.getItem(LAST_URL_KEY) ?? DEFAULT_RELAY_URL

export function useSyncStatus(): SyncStatus {
  const { host } = useHost()
  const [status, setStatus] = useState<SyncStatus>({ state: 'off' })
  useEffect(() => host.onSyncStatus(setStatus), [host])
  return status
}

const ICONS = { off: CloudOff, connecting: Loader2, online: Cloud, offline: CloudOff, error: AlertTriangle } as const

/** 側欄底部的同步狀態；點了打開同步設定。 */
export function SyncIndicator({ workspaceId }: { workspaceId: string }) {
  const t = useT()
  const status = useSyncStatus()
  const [open, setOpen] = useState(false)
  const Icon = ICONS[status.state]
  const label = t(`sync.state.${status.state}`)
  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 gap-1.5 px-2 text-xs text-muted-foreground"
            onClick={() => setOpen(true)}
            aria-label={`${t('sync.title')}：${label}`}
            data-testid="sync-status"
            data-state={status.state}
          >
            <Icon className={`size-4 ${status.state === 'connecting' ? 'animate-spin' : ''} ${status.state === 'online' ? 'text-emerald-600 dark:text-emerald-400' : ''} ${status.state === 'error' ? 'text-destructive' : ''}`} />
            {status.state !== 'off' && label}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{status.message ? `${label}：${status.message}` : `${t('sync.title')}：${label}`}</TooltipContent>
      </Tooltip>
      <SyncDialog open={open} onClose={() => setOpen(false)} workspaceId={workspaceId} status={status} />
    </>
  )
}

function SyncDialog({ open, onClose, workspaceId, status }: { open: boolean; onClose: () => void; workspaceId: string; status: SyncStatus }) {
  const t = useT()
  const { host } = useHost()
  const [config, setConfig] = useState<SyncConfig | null | undefined>(undefined)
  const [url, setUrl] = useState(lastUrl)
  const [room, setRoom] = useState(workspaceId)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!open) return
    setConfig(undefined)
    void host.getSyncConfig().then((c) => {
      setConfig(c)
      setUrl(c?.url ?? lastUrl())
      setRoom(c?.room ?? workspaceId)
    })
  }, [open, host, workspaceId])

  const apply = async (c: SyncConfig | null) => {
    setBusy(true)
    try {
      await host.setSyncConfig(c)
      if (c) localStorage.setItem(LAST_URL_KEY, c.url.trim())
      setConfig(c ? { url: c.url.trim(), room: c.room.trim() } : null)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-testid="sync-dialog">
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
            <p className="text-xs text-muted-foreground">{t('sync.shareHint')}</p>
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
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="sync-room">{t('sync.room')}</Label>
              <Input id="sync-room" value={room} onChange={(e) => setRoom(e.target.value)} data-testid="sync-room-input" />
              <p className="text-xs text-muted-foreground">{t('sync.roomHint')}</p>
            </div>
          </form>
        )}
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
            <Button type="submit" form="sync-form" disabled={busy || config === undefined || !url.trim() || !room.trim()} data-testid="sync-start">
              {t('sync.start')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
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

/** 「加入 Relay 上的工作區」：建立新的本地工作區，連到別人分享的 room。 */
export function JoinDialog({ open, onClose, onJoin }: { open: boolean; onClose: () => void; onJoin: (name: string, config: SyncConfig) => Promise<void> }) {
  const t = useT()
  const [name, setName] = useState('')
  const [url, setUrl] = useState(lastUrl)
  const [room, setRoom] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (open) {
      setName('')
      setRoom('')
      setUrl(lastUrl())
    }
  }, [open])
  const ok = name.trim() && url.trim() && room.trim()
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-testid="join-dialog">
        <form
          className="flex flex-col gap-4"
          onSubmit={async (e) => {
            e.preventDefault()
            if (!ok) return
            setBusy(true)
            try {
              await onJoin(name.trim(), { url: url.trim(), room: room.trim() })
              localStorage.setItem(LAST_URL_KEY, url.trim())
              onClose()
            } catch (err) {
              toast.error(err instanceof Error ? err.message : String(err))
            } finally {
              setBusy(false)
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>{t('sync.joinTitle')}</DialogTitle>
            <DialogDescription>{t('sync.joinDescription')}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="join-name">{t('workspace.namePlaceholder')}</Label>
            <Input id="join-name" autoFocus value={name} onChange={(e) => setName(e.target.value)} data-testid="join-name" />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="join-url">{t('sync.url')}</Label>
            <Input id="join-url" value={url} onChange={(e) => setUrl(e.target.value)} data-testid="join-url" />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="join-room">{t('sync.room')}</Label>
            <Input id="join-room" value={room} onChange={(e) => setRoom(e.target.value)} data-testid="join-room" />
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={!ok || busy} data-testid="join-submit">
              {t('sync.join')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
