// 設定頁的「帳號」：目前工作區同步的那台 Relay 的帳號。個人存取 token（給 MCP）、改密碼、登出；管理員可以發註冊邀請。
import type { RelayToken, SyncConfig } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { Button } from '@share-doc/ui-kit/components/button'
import { Input } from '@share-doc/ui-kit/components/input'
import { Copy, KeyRound, LogOut, Trash2, UserPlus } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { useHost } from '../host-context'
import { AuthForm, inviteLink, relayApi, useRelayUser } from './RelayAccount'
import { SettingsTabs } from './SettingsTabs'

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

function Secret({ value, testId }: { value: string; testId: string }) {
  const t = useT()
  return (
    <div className="flex items-center gap-2">
      <code className="min-w-0 flex-1 truncate rounded bg-muted px-2 py-1 font-mono text-xs select-all" data-testid={testId}>
        {value}
      </code>
      <Button variant="ghost" size="icon-sm" aria-label={t('sync.copy')} onClick={() => void navigator.clipboard.writeText(value).then(() => toast.success(t('sync.copied')))}>
        <Copy />
      </Button>
    </div>
  )
}

export function AccountSettings() {
  const t = useT()
  const { host } = useHost()
  const [config, setConfig] = useState<SyncConfig | null | undefined>(undefined)
  useEffect(() => {
    void host.getSyncConfig().then(setConfig)
  }, [host])
  const { user, refresh } = useRelayUser(config?.url ?? null)

  if (config === undefined || user === undefined) return null
  if (!config) return <p className="text-sm text-muted-foreground">{t('account.notSynced')}</p>
  if (!user) return <AuthForm url={config.url} onDone={refresh} />
  // 註冊邀請只有管理員看得到
  const tabs: ('profile' | 'tokens' | 'invite')[] = user.isAdmin ? ['profile', 'tokens', 'invite'] : ['profile', 'tokens']
  return (
    <div className="flex flex-col gap-4 text-sm" data-testid="account-settings">
      <SettingsTabs tabs={tabs}>
        {(tab) =>
          tab === 'profile' ? (
            <>
              <div className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate">{user.name}</div>
                  <div className="truncate text-xs text-muted-foreground" data-testid="account-email">
                    {user.email}
                  </div>
                </div>
              </div>
              <ChangePassword url={config.url} />
              <div className="border-t pt-3">
                <Button size="sm" variant="ghost" onClick={() => void host.relayLogout(config.url).then(refresh)} data-testid="account-logout">
                  <LogOut />
                  {t('account.logout')}
                </Button>
              </div>
            </>
          ) : tab === 'tokens' ? (
            <Tokens url={config.url} />
          ) : (
            <AdminInvite url={config.url} />
          )
        }
      </SettingsTabs>
    </div>
  )
}

function Tokens({ url }: { url: string }) {
  const t = useT()
  const { host } = useHost()
  const [tokens, setTokens] = useState<RelayToken[]>([])
  const [label, setLabel] = useState('')
  const [created, setCreated] = useState('')
  const [createdKey, setCreatedKey] = useState('')
  const load = useCallback(async () => {
    try {
      setTokens(await relayApi<RelayToken[]>(host, url, 'GET', '/api/tokens'))
    } catch (e) {
      toast.error(message(e))
    }
  }, [host, url])
  useEffect(() => {
    void load()
  }, [load])
  const fmt = (ms: number) => new Date(ms).toLocaleString()
  return (
    <div className="flex flex-col gap-2">
      <div>
        <div className="font-medium">{t('account.tokens')}</div>
        <p className="text-xs text-muted-foreground">{t('account.tokensHint')}</p>
      </div>
      {tokens.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('account.noTokens')}</p>
      ) : (
        <ul className="flex flex-col divide-y rounded-md border">
          {tokens.map((tk) => (
            <li key={tk.id} className="flex items-center gap-2 px-3 py-1.5" data-testid="token-row">
              <KeyRound className="size-4 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{tk.label}</span>
              <span className="text-xs text-muted-foreground">{t('account.lastUsed', { time: fmt(tk.lastUsed) })}</span>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t('account.revoke')}
                onClick={() =>
                  void relayApi(host, url, 'DELETE', `/api/tokens/${tk.id}`).then(
                    () => load(),
                    (e) => toast.error(message(e)),
                  )
                }
                data-testid="token-revoke"
              >
                <Trash2 />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          void relayApi<{ token: string; info: RelayToken }>(host, url, 'POST', '/api/tokens', { label }).then(
            async (r) => {
              setCreated(r.token)
              setCreatedKey('')
              setLabel('')
              void load()
              // 開啟了端對端加密的帳號：MCP 也要一把自己的金鑰（工作區金鑰由成員的 App 上線時自動包給它）
              const e2ee = await host.e2eeStatus(url)
              if (e2ee.ok && e2ee.data.configured) {
                const k = await host.e2eeTokenKey(url, r.info.id)
                if (k.ok) setCreatedKey(k.data)
                else toast.error(k.message)
              }
            },
            (err) => toast.error(message(err)),
          )
        }}
      >
        <Input className="h-8" value={label} placeholder={t('account.tokenLabel')} onChange={(e) => setLabel(e.target.value)} data-testid="token-label" />
        <Button type="submit" size="sm" variant="outline" disabled={!label.trim()} data-testid="token-create">
          {t('account.createToken')}
        </Button>
      </form>
      {created && (
        <div className="flex flex-col gap-1">
          <p className="text-xs text-muted-foreground">{t('account.tokenCreated')}</p>
          <Secret value={created} testId="token-value" />
          {createdKey && (
            <>
              <p className="text-xs text-muted-foreground">{t('e2ee.mcpKey')}</p>
              <Secret value={createdKey} testId="token-e2ee-key" />
            </>
          )}
        </div>
      )}
    </div>
  )
}

function ChangePassword({ url }: { url: string }) {
  const t = useT()
  const { host } = useHost()
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault()
        void relayApi(host, url, 'POST', '/api/me/password', { current, new: next }).then(
          () => {
            setCurrent('')
            setNext('')
            toast.success(t('account.passwordChanged'))
          },
          (err) => toast.error(message(err)),
        )
      }}
    >
      <div className="font-medium">{t('account.changePassword')}</div>
      <div className="flex gap-2">
        <Input className="h-8" type="password" autoComplete="current-password" placeholder={t('account.currentPassword')} value={current} onChange={(e) => setCurrent(e.target.value)} />
        <Input className="h-8" type="password" autoComplete="new-password" placeholder={t('account.newPassword')} value={next} onChange={(e) => setNext(e.target.value)} />
        <Button type="submit" size="sm" variant="outline" disabled={!current || !next}>
          {t('account.changePassword')}
        </Button>
      </div>
    </form>
  )
}

function AdminInvite({ url }: { url: string }) {
  const t = useT()
  const { host } = useHost()
  const [link, setLink] = useState('')
  return (
    <div className="flex flex-col gap-2">
      <Button
        size="sm"
        variant="outline"
        className="self-start"
        onClick={() =>
          void relayApi<{ code: string }>(host, url, 'POST', '/api/admin/invites', {}).then(
            (r) => setLink(inviteLink(url, r.code)),
            (e) => toast.error(message(e)),
          )
        }
        data-testid="admin-invite"
      >
        <UserPlus />
        {t('account.adminInvite')}
      </Button>
      {link && (
        <div className="flex flex-col gap-1">
          <p className="text-xs text-muted-foreground">{t('account.registerInviteCreated')}</p>
          <Secret value={link} testId="admin-invite-link" />
        </div>
      )}
    </div>
  )
}
