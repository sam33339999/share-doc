// 同步設定裡的「端對端加密」：工作區的狀態、這台裝置的金鑰（第一次設定、用恢復碼還原）、擁有者開啟加密。
// 設計見 docs/architecture.md 第 6 節。私鑰只在 Host 端；UI 只看得到恢復碼（設定時顯示一次）。
import type { E2eeAccountStatus, SyncConfig, SyncStatus } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { Button } from '@share-doc/ui-kit/components/button'
import { Checkbox } from '@share-doc/ui-kit/components/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@share-doc/ui-kit/components/dialog'
import { Label } from '@share-doc/ui-kit/components/label'
import { Textarea } from '@share-doc/ui-kit/components/textarea'
import { Copy, KeyRound, Loader2, Lock, LockOpen } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { useHost } from '../host-context'

export function E2eeSection({ config, status }: { config: SyncConfig; status: SyncStatus }) {
  const t = useT()
  const { host } = useHost()
  const [account, setAccount] = useState<E2eeAccountStatus | null>(null)
  const [code, setCode] = useState<string | null>(null)
  const [restoring, setRestoring] = useState(false)
  const [enabling, setEnabling] = useState(false)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    const r = await host.e2eeStatus(config.url)
    setAccount(r.ok ? r.data : null)
  }, [host, config.url])
  useEffect(() => {
    void load()
  }, [load, status.code, status.e2ee])

  /** 第一次設定（或重設）帳號金鑰：顯示恢復碼。 */
  const setup = async () => {
    setBusy(true)
    try {
      const r = await host.e2eeSetup(config.url)
      if (!r.ok) return void toast.error(r.message)
      setCode(r.data.recoveryCode)
      await load()
    } finally {
      setBusy(false)
    }
  }

  const locked = status.code === 'e2ee-locked'
  const waiting = status.code === 'e2ee-no-key'
  const canEnable = !status.e2ee && status.role === 'owner' && status.state === 'online'
  return (
    <div className="flex flex-col gap-2 rounded-md border px-3 py-2" data-testid="e2ee-section" data-e2ee={status.e2ee ?? 0}>
      <div className="flex items-center gap-2 font-medium">
        {status.e2ee || locked || waiting ? <Lock className="size-4" /> : <LockOpen className="size-4 text-muted-foreground" />}
        {t('e2ee.title')}
      </div>
      {status.e2ee ? (
        <p className="text-muted-foreground" data-testid="e2ee-on">
          {t('e2ee.on', { generation: status.e2ee })}
        </p>
      ) : locked ? (
        <p className="text-muted-foreground" data-testid="e2ee-locked">
          {account?.configured ? t('e2ee.lockedRestore') : t('e2ee.lockedSetup')}
        </p>
      ) : waiting ? (
        <p className="text-muted-foreground" data-testid="e2ee-waiting">
          {t('e2ee.waiting')}
        </p>
      ) : (
        <p className="text-muted-foreground">{t('e2ee.off')}</p>
      )}
      {account?.unlocked && account.fingerprint && (
        <p className="text-xs text-muted-foreground" data-testid="e2ee-fingerprint">
          {t('e2ee.fingerprint', { fingerprint: account.fingerprint })}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {account && !account.configured && (locked || canEnable) && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void setup()} data-testid="e2ee-setup">
            <KeyRound />
            {t('e2ee.setup')}
          </Button>
        )}
        {account?.configured && !account.unlocked && (
          <Button size="sm" variant="outline" onClick={() => setRestoring(true)} data-testid="e2ee-restore">
            <KeyRound />
            {t('e2ee.restore')}
          </Button>
        )}
        {canEnable && account?.unlocked && (
          <Button size="sm" onClick={() => setEnabling(true)} data-testid="e2ee-enable">
            <Lock />
            {t('e2ee.enable')}
          </Button>
        )}
      </div>
      <RecoveryCodeDialog code={code} onClose={() => setCode(null)} />
      <RestoreDialog
        open={restoring}
        onClose={() => setRestoring(false)}
        onRestore={async (c) => {
          const r = await host.e2eeRestore(config.url, c)
          if (!r.ok) return r.message
          toast.success(t('e2ee.restored'))
          await load()
          return null
        }}
        onForgot={async () => {
          setRestoring(false)
          await setup()
        }}
      />
      <EnableDialog open={enabling} onClose={() => setEnabling(false)} />
    </div>
  )
}

/** 顯示恢復碼：抄下來確認之後才能關。 */
function RecoveryCodeDialog({ code, onClose }: { code: string | null; onClose: () => void }) {
  const t = useT()
  const [saved, setSaved] = useState(false)
  useEffect(() => setSaved(false), [code])
  const words = code?.split(' ') ?? []
  return (
    <Dialog open={code !== null} onOpenChange={(o) => !o && saved && onClose()}>
      <DialogContent className="sm:max-w-lg" data-testid="e2ee-recovery-dialog" onInteractOutside={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{t('e2ee.recoveryTitle')}</DialogTitle>
          <DialogDescription>{t('e2ee.recoveryDescription')}</DialogDescription>
        </DialogHeader>
        <ol className="grid grid-cols-3 gap-x-4 gap-y-1 rounded-md border bg-muted px-4 py-3 font-mono text-sm sm:grid-cols-4" data-testid="e2ee-recovery-code" data-code={code ?? ''}>
          {words.map((w, i) => (
            <li key={i} className="flex gap-1.5">
              <span className="w-5 text-right text-muted-foreground select-none">{i + 1}.</span>
              <span>{w}</span>
            </li>
          ))}
        </ol>
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          onClick={() => void navigator.clipboard.writeText(code ?? '').then(() => toast.success(t('sync.copied')))}
        >
          <Copy />
          {t('e2ee.copyCode')}
        </Button>
        <p className="text-sm text-destructive">{t('e2ee.recoveryWarning')}</p>
        <Label className="flex items-center gap-2 text-sm font-normal">
          <Checkbox checked={saved} onCheckedChange={(v) => setSaved(v === true)} data-testid="e2ee-recovery-saved" />
          {t('e2ee.recoverySaved')}
        </Label>
        <DialogFooter>
          <Button disabled={!saved} onClick={onClose} data-testid="e2ee-recovery-done">
            {t('common.done')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function RestoreDialog({ open, onClose, onRestore, onForgot }: { open: boolean; onClose: () => void; onRestore: (code: string) => Promise<string | null>; onForgot: () => void }) {
  const t = useT()
  const [code, setCode] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [forgot, setForgot] = useState(false)
  useEffect(() => {
    if (open) {
      setCode('')
      setError('')
      setForgot(false)
    }
  }, [open])
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md" data-testid="e2ee-restore-dialog">
        <DialogHeader>
          <DialogTitle>{t('e2ee.restoreTitle')}</DialogTitle>
          <DialogDescription>{t('e2ee.restoreDescription')}</DialogDescription>
        </DialogHeader>
        <form
          id="e2ee-restore-form"
          onSubmit={(e) => {
            e.preventDefault()
            setBusy(true)
            setError('')
            void onRestore(code)
              .then((err) => (err ? setError(err) : onClose()))
              .finally(() => setBusy(false))
          }}
        >
          <Textarea autoFocus rows={4} className="font-mono" value={code} onChange={(e) => setCode(e.target.value)} placeholder={t('e2ee.restorePlaceholder')} data-testid="e2ee-restore-input" />
        </form>
        {error && (
          <p className="text-sm text-destructive" role="alert" data-testid="e2ee-restore-error">
            {error}
          </p>
        )}
        {forgot ? (
          <div className="flex flex-col gap-2 rounded-md border border-destructive/50 px-3 py-2 text-sm">
            <p>{t('e2ee.resetWarning')}</p>
            <Button size="sm" variant="destructive" className="self-start" onClick={onForgot} data-testid="e2ee-reset">
              {t('e2ee.reset')}
            </Button>
          </div>
        ) : (
          <button type="button" className="self-start text-xs text-muted-foreground underline" onClick={() => setForgot(true)}>
            {t('e2ee.forgot')}
          </button>
        )}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" form="e2ee-restore-form" disabled={busy || code.trim().split(/\s+/).length < 24} data-testid="e2ee-restore-submit">
            {busy && <Loader2 className="animate-spin" />}
            {t('e2ee.restore')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** 開啟端對端加密：說明（單向、GitHub 匯出是明文、成員要設定金鑰），確認後轉換。 */
function EnableDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT()
  const { host } = useHost()
  const [sure, setSure] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (open) setSure(false)
  }, [open])
  const enable = async () => {
    setBusy(true)
    try {
      const r = await host.e2eeEnable()
      if (!r.ok) return void toast.error(r.message)
      toast.success(t('e2ee.enabled'))
      onClose()
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog open={open} onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="sm:max-w-md" data-testid="e2ee-enable-dialog">
        <DialogHeader>
          <DialogTitle>{t('e2ee.enableTitle')}</DialogTitle>
          <DialogDescription>{t('e2ee.enableDescription')}</DialogDescription>
        </DialogHeader>
        <ul className="list-disc space-y-1 pl-5 text-sm">
          <li>{t('e2ee.enableOneWay')}</li>
          <li>{t('e2ee.enableMembers')}</li>
          <li>{t('e2ee.enableNoShare')}</li>
          <li>{t('e2ee.enableGitHub')}</li>
        </ul>
        <Label className="flex items-center gap-2 text-sm font-normal">
          <Checkbox checked={sure} onCheckedChange={(v) => setSure(v === true)} data-testid="e2ee-enable-sure" />
          {t('e2ee.enableSure')}
        </Label>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button disabled={!sure || busy} onClick={() => void enable()} data-testid="e2ee-enable-confirm">
            {busy && <Loader2 className="animate-spin" />}
            {busy ? t('e2ee.enabling') : t('e2ee.enable')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
