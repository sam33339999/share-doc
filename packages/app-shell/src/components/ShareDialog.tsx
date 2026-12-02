// 單篇分享：把某一頁（資料夾、資料庫、筆記）分享給別人，或開分享連結。只有工作區的擁有者看得到這個按鈕。
import type { RelayDocShares, Role, SyncConfig } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import type { TreeNode } from '@share-doc/model'
import { Button } from '@share-doc/ui-kit/components/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@share-doc/ui-kit/components/dialog'
import { Input } from '@share-doc/ui-kit/components/input'
import { Copy, Share2, UserMinus } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { useCommand } from '../commands'
import { useHost } from '../host-context'
import { inviteLink, relayApi } from './RelayAccount'
import { useSyncStatus } from './SyncPanel'

const ROLES: Role[] = ['editor', 'viewer']
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** 頁面標題列的「分享」按鈕：工作區的擁有者、正在同步時才出現。 */
export function ShareButton({ node }: { node: TreeNode }) {
  const t = useT()
  const { host } = useHost()
  const status = useSyncStatus()
  const [config, setConfig] = useState<SyncConfig | null>(null)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    void host.getSyncConfig().then(setConfig)
  }, [host, status.state])
  const visible = status.role === 'owner' && !!config
  useCommand('share', visible && (() => setOpen(true)))
  if (!visible) return null
  return (
    <>
      <Button variant="ghost" size="sm" className="h-7 gap-1 px-2 text-xs" onClick={() => setOpen(true)} data-testid="share-button">
        <Share2 className="size-3.5" />
        {t('share.button')}
      </Button>
      <ShareDialog open={open} onClose={() => setOpen(false)} node={node} />
    </>
  )
}

/** 分享某一頁的對話框（頁面的「分享」按鈕、檔案樹的右鍵選單都用這個）。 */
export function ShareDialog({ open, onClose, node }: { open: boolean; onClose: () => void; node: TreeNode }) {
  const { host } = useHost()
  const [config, setConfig] = useState<SyncConfig | null>(null)
  useEffect(() => {
    if (open) void host.getSyncConfig().then(setConfig)
  }, [open, host])
  if (!config) return null
  return <ShareDialogBody open={open} onClose={onClose} node={node} config={config} />
}

function ShareDialogBody({ open, onClose, node, config }: { open: boolean; onClose: () => void; node: TreeNode; config: SyncConfig }) {
  const sync = useSyncStatus()
  const t = useT()
  const { host } = useHost()
  const [shares, setShares] = useState<RelayDocShares | null>(null)
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<Role>('viewer')
  const [linkRole, setLinkRole] = useState<Role>('viewer')
  const [link, setLink] = useState('')
  const base = `/api/rooms/${encodeURIComponent(config.room)}/docs/${encodeURIComponent(node.id)}`

  const load = useCallback(async () => {
    try {
      setShares(await relayApi<RelayDocShares>(host, config.url, 'GET', `${base}/share`))
    } catch (e) {
      toast.error(message(e))
    }
  }, [host, config.url, base])
  useEffect(() => {
    if (!open) return
    setLink('')
    void load()
  }, [open, load])

  const run = async (f: () => Promise<unknown>, done?: string) => {
    try {
      await f()
      if (done) toast.success(done)
    } catch (e) {
      toast.error(message(e))
    }
    await load()
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-testid="share-dialog">
        <DialogHeader>
          <DialogTitle>{t('share.title', { title: node.title || t('note.titlePlaceholder') })}</DialogTitle>
          <DialogDescription>{t('share.description')}</DialogDescription>
        </DialogHeader>
        {sync.e2ee ? (
          <p className="text-xs text-muted-foreground" data-testid="share-e2ee-hint">
            {t('share.e2eeHint')}
          </p>
        ) : null}
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            void run(async () => {
              const r = await relayApi<{ name: string }>(host, config.url, 'POST', `${base}/share`, { email, role })
              setEmail('')
              toast.success(t('share.added', { name: r.name }))
            })
          }}
        >
          <Input className="h-8" type="email" placeholder={t('share.email')} value={email} onChange={(e) => setEmail(e.target.value)} data-testid="share-email" />
          <select className="h-8 rounded-md border bg-background px-2 text-sm" value={role} onChange={(e) => setRole(e.target.value as Role)} data-testid="share-role">
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {t(`account.roles.${r}`)}
              </option>
            ))}
          </select>
          <Button type="submit" size="sm" disabled={!email.trim()} data-testid="share-add">
            {t('share.add')}
          </Button>
        </form>
        {shares && shares.users.length === 0 && <p className="text-sm text-muted-foreground">{t('share.empty')}</p>}
        {shares && shares.users.length > 0 && (
          <ul className="flex flex-col divide-y rounded-md border text-sm">
            {shares.users.map((u) => (
              <li key={u.userId} className="flex items-center gap-2 px-3 py-2" data-testid="share-row" data-email={u.email}>
                <div className="min-w-0 flex-1">
                  <div className="truncate">{u.name}</div>
                  <div className="truncate text-xs text-muted-foreground">{u.email}</div>
                </div>
                <span className="text-xs text-muted-foreground">{t(`account.roles.${u.role}`)}</span>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('share.remove')}
                  onClick={() => void run(() => relayApi(host, config.url, 'DELETE', `${base}/share/${u.userId}`), t('share.removed', { name: u.name }))}
                  data-testid="share-remove"
                >
                  <UserMinus />
                </Button>
              </li>
            ))}
          </ul>
        )}
        <div className="flex flex-col gap-2 border-t pt-3">
          <div className="text-sm font-medium">{t('share.link')}</div>
          <p className="text-xs text-muted-foreground" data-testid="share-link-state">
            {shares?.link ? t('share.linkOn', { role: t(`account.roles.${shares.link}`) }) : t('share.linkOff')}
          </p>
          <div className="flex items-center gap-2">
            <select className="h-8 rounded-md border bg-background px-2 text-sm" value={linkRole} onChange={(e) => setLinkRole(e.target.value as Role)} data-testid="share-link-role">
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {t(`account.roles.${r}`)}
                </option>
              ))}
            </select>
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                void run(async () => {
                  const { code } = await relayApi<{ code: string }>(host, config.url, 'POST', `${base}/link`, { role: linkRole })
                  // 端對端加密：連結帶一把金鑰（#k= 後面不會送到伺服器），拿到的人不用等成員上線
                  let fragment = ''
                  if (sync.e2ee) {
                    const k = await host.e2eeLinkKey(node.id)
                    if (k.ok) fragment = `#k=${k.data}`
                    else toast.error(k.message)
                  }
                  setLink(inviteLink(config.url, code) + fragment)
                })
              }
              data-testid="share-link-create"
            >
              {shares?.link ? t('share.regenerate') : t('share.createLink')}
            </Button>
            {shares?.link && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  void run(async () => {
                    await relayApi(host, config.url, 'DELETE', `${base}/link`)
                    setLink('')
                  })
                }
                data-testid="share-link-revoke"
              >
                {t('share.revokeLink')}
              </Button>
            )}
          </div>
          {link && (
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded bg-muted px-2 py-1 font-mono text-xs select-all" data-testid="share-link">
                {link}
              </code>
              <Button variant="ghost" size="icon-sm" aria-label={t('sync.copy')} onClick={() => void navigator.clipboard.writeText(link).then(() => toast.success(t('sync.copied')))}>
                <Copy />
              </Button>
            </div>
          )}
          <p className="text-xs text-muted-foreground">{t('share.linkHint')}</p>
          <p className="text-xs text-muted-foreground">{t('share.guestHint')}</p>
        </div>
      </DialogContent>
    </Dialog>
  )
}
