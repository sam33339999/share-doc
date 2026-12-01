// 退出工作區（同步中的工作區：從 Relay 的成員或分享裡移除自己，可以順便刪掉本機的副本）、刪除本機的工作區（沒有同步的）。
import { useT } from '@share-doc/i18n'
import { Button } from '@share-doc/ui-kit/components/button'
import { Checkbox } from '@share-doc/ui-kit/components/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@share-doc/ui-kit/components/dialog'
import { Label } from '@share-doc/ui-kit/components/label'
import { Loader2 } from 'lucide-react'
import { useEffect, useState } from 'react'

export function LeaveDialog({
  open,
  synced,
  name,
  onClose,
  onConfirm,
}: {
  open: boolean
  /** 同步中：退出；沒有同步：只能刪掉本機的。 */
  synced: boolean
  name: string
  onClose: () => void
  /** 回傳錯誤訊息（null = 成功）。 */
  onConfirm: (deleteLocal: boolean) => Promise<string | null>
}) {
  const t = useT()
  const [deleteLocal, setDeleteLocal] = useState(!synced)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (open) {
      setDeleteLocal(!synced)
      setError('')
    }
  }, [open, synced])
  return (
    <Dialog open={open} onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="sm:max-w-md" data-testid="leave-dialog">
        <DialogHeader>
          <DialogTitle>{synced ? t('workspace.leaveTitle', { name }) : t('workspace.deleteTitle', { name })}</DialogTitle>
          <DialogDescription>{synced ? t('workspace.leaveDescription') : t('workspace.deleteDescription')}</DialogDescription>
        </DialogHeader>
        {synced && (
          <Label className="flex items-center gap-2 text-sm font-normal">
            <Checkbox checked={deleteLocal} onCheckedChange={(v) => setDeleteLocal(v === true)} data-testid="leave-delete-local" />
            {t('workspace.leaveDeleteLocal')}
          </Label>
        )}
        {error && (
          <p className="text-sm text-destructive" role="alert" data-testid="leave-error">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            variant="destructive"
            disabled={busy}
            onClick={() => {
              setBusy(true)
              setError('')
              void onConfirm(deleteLocal)
                .then((err) => (err ? setError(err) : onClose()))
                .finally(() => setBusy(false))
            }}
            data-testid="leave-confirm"
          >
            {busy && <Loader2 className="animate-spin" />}
            {synced ? t('workspace.leave') : t('common.delete')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
