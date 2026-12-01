// 同步設定裡給擁有者的「備份和搬家」：下載 Relay 上整個工作區的備份、搬到另一台 Relay。
import type { SyncConfig } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { Button } from '@share-doc/ui-kit/components/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@share-doc/ui-kit/components/dialog'
import { Input } from '@share-doc/ui-kit/components/input'
import { Label } from '@share-doc/ui-kit/components/label'
import { Download, Loader2, Truck } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { useHost } from '../host-context'
import { rememberRelay } from '../relay-history'
import { AuthForm, parseJoinInput, useRelayUser } from './RelayAccount'

/** 讓瀏覽器（或 Electron）存檔。 */
function saveFile(name: string, data: Uint8Array) {
  const url = URL.createObjectURL(new Blob([data as BlobPart], { type: 'application/octet-stream' }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

export function RelayBackup({ config, onMoved }: { config: SyncConfig; onMoved: () => void }) {
  const t = useT()
  const { host } = useHost()
  const [busy, setBusy] = useState(false)
  const [moving, setMoving] = useState(false)
  return (
    <div className="flex flex-col gap-2 rounded-md border px-3 py-2" data-testid="relay-backup">
      <div className="font-medium">{t('relayBackup.title')}</div>
      <p className="text-xs text-muted-foreground">{t('relayBackup.hint')}</p>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => {
            setBusy(true)
            void host
              .relayBackup()
              .then((r) => {
                if (!r.ok) return void toast.error(r.message)
                saveFile(r.data.fileName, r.data.data)
                toast.success(t('relayBackup.downloaded', { name: r.data.fileName }))
              })
              .finally(() => setBusy(false))
          }}
          data-testid="relay-backup-download"
        >
          {busy ? <Loader2 className="animate-spin" /> : <Download />}
          {t('relayBackup.download')}
        </Button>
        <Button size="sm" variant="outline" onClick={() => setMoving(true)} data-testid="relay-move">
          <Truck />
          {t('relayBackup.move')}
        </Button>
      </div>
      <MoveDialog open={moving} from={config} onClose={() => setMoving(false)} onMoved={onMoved} />
    </div>
  )
}

function MoveDialog({ open, from, onClose, onMoved }: { open: boolean; from: SyncConfig; onClose: () => void; onMoved: () => void }) {
  const t = useT()
  const { host } = useHost()
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const url = parseJoinInput(input)?.url ?? null
  const { user, refresh } = useRelayUser(open && url ? url : null)
  useEffect(() => {
    if (open) setInput('')
  }, [open])
  const move = async () => {
    if (!url) return
    setBusy(true)
    try {
      const r = await host.relayMove(url)
      if (!r.ok) return void toast.error(r.message)
      rememberRelay(url)
      onMoved()
      toast.success(r.data.skipped.length ? t('relayBackup.movedSkipped', { emails: r.data.skipped.join(', ') }) : t('relayBackup.moved'))
      onClose()
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog open={open} onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-md" data-testid="relay-move-dialog">
        <DialogHeader>
          <DialogTitle>{t('relayBackup.moveTitle')}</DialogTitle>
          <DialogDescription>{t('relayBackup.moveDescription', { from: from.url })}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="move-url">{t('sync.url')}</Label>
          <Input id="move-url" autoFocus value={input} onChange={(e) => setInput(e.target.value)} placeholder="wss://…/sync" data-testid="relay-move-url" />
        </div>
        {url && user === null && <AuthForm url={url} onDone={refresh} />}
        {url && user && <p className="text-xs text-muted-foreground">{t('account.signedInAs', { email: user.email })}</p>}
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button disabled={!url || !user || busy} onClick={() => void move()} data-testid="relay-move-confirm">
            {busy && <Loader2 className="animate-spin" />}
            {t('relayBackup.moveConfirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
