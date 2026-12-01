// 工作區的成員：列出成員和權限；擁有者可以改權限、移除成員、產生邀請連結。
import type { RelayMember, RelayUser, Role, SyncConfig } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { Button } from '@share-doc/ui-kit/components/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@share-doc/ui-kit/components/dialog'
import { Copy, UserMinus } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { useHost } from '../host-context'
import { inviteLink, relayApi } from './RelayAccount'

const ROLES: Role[] = ['owner', 'editor', 'viewer']

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

export function MembersDialog({ open, onClose, config, me }: { open: boolean; onClose: () => void; config: SyncConfig; me: RelayUser | null }) {
  const t = useT()
  const { host } = useHost()
  const [members, setMembers] = useState<RelayMember[] | null>(null)
  const [inviteRole, setInviteRole] = useState<Role>('editor')
  const [link, setLink] = useState('')
  const room = encodeURIComponent(config.room)

  const load = useCallback(async () => {
    try {
      setMembers(await relayApi<RelayMember[]>(host, config.url, 'GET', `/api/rooms/${room}/members`))
    } catch (e) {
      toast.error(message(e))
      setMembers([])
    }
  }, [host, config.url, room])
  useEffect(() => {
    if (!open) return
    setLink('')
    void load()
  }, [open, load])

  const myRole = members?.find((m) => m.userId === me?.id)?.role
  const owner = myRole === 'owner'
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
      <DialogContent data-testid="members-dialog">
        <DialogHeader>
          <DialogTitle>{t('members.title')}</DialogTitle>
          <DialogDescription>{t('members.description')}</DialogDescription>
        </DialogHeader>
        <ul className="flex flex-col divide-y rounded-md border text-sm">
          {(members ?? []).map((m) => (
            <li key={m.userId} className="flex items-center gap-2 px-3 py-2" data-testid="member-row" data-email={m.email}>
              <div className="min-w-0 flex-1">
                <div className="truncate">
                  {m.name}
                  {m.userId === me?.id && <span className="text-muted-foreground">{t('members.you')}</span>}
                </div>
                <div className="truncate text-xs text-muted-foreground">{m.email}</div>
              </div>
              {owner ? (
                <select
                  className="h-8 rounded-md border bg-background px-2 text-sm"
                  value={m.role}
                  aria-label={t('sync.role')}
                  onChange={(e) =>
                    void run(() => relayApi(host, config.url, 'PATCH', `/api/rooms/${room}/members/${m.userId}`, { role: e.target.value }), t('members.roleChanged', { name: m.name }))
                  }
                  data-testid="member-role"
                >
                  {ROLES.map((r) => (
                    <option key={r} value={r}>
                      {t(`account.roles.${r}`)}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="text-xs text-muted-foreground" data-testid="member-role-label">
                  {t(`account.roles.${m.role}`)}
                </span>
              )}
              {owner && m.userId !== me?.id && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('members.remove')}
                  onClick={() => void run(() => relayApi(host, config.url, 'DELETE', `/api/rooms/${room}/members/${m.userId}`), t('members.removed', { name: m.name }))}
                  data-testid="member-remove"
                >
                  <UserMinus />
                </Button>
              )}
            </li>
          ))}
        </ul>
        {owner && (
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2 text-sm">
              <span>{t('members.inviteRole')}</span>
              <select className="h-8 rounded-md border bg-background px-2" value={inviteRole} onChange={(e) => setInviteRole(e.target.value as Role)} data-testid="invite-role">
                {ROLES.map((r) => (
                  <option key={r} value={r}>
                    {t(`account.roles.${r}`)}
                  </option>
                ))}
              </select>
              <Button
                size="sm"
                variant="outline"
                className="ml-auto"
                onClick={() =>
                  void run(async () => {
                    const { code } = await relayApi<{ code: string }>(host, config.url, 'POST', `/api/rooms/${room}/invites`, { role: inviteRole })
                    setLink(inviteLink(config.url, code))
                  })
                }
                data-testid="invite-create"
              >
                {t('members.createInvite')}
              </Button>
            </div>
            {link && (
              <div className="flex flex-col gap-1">
                <p className="text-xs text-muted-foreground">{t('members.inviteHint')}</p>
                <div className="flex items-center gap-2">
                  <code className="min-w-0 flex-1 truncate rounded bg-muted px-2 py-1 font-mono text-xs select-all" data-testid="invite-link">
                    {link}
                  </code>
                  <Button variant="ghost" size="icon-sm" aria-label={t('sync.copy')} onClick={() => void navigator.clipboard.writeText(link).then(() => toast.success(t('sync.copied')))}>
                    <Copy />
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
