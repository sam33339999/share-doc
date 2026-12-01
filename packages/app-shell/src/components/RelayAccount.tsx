// Relay 帳號的共用元件：登入 / 註冊表單、邀請連結、帶錯誤代碼的 API 呼叫。
// 登入 token 只放在 Host 端（桌面版在 main process），這裡只拿得到帳號資料。
import { relayOrigin, type Host, type RelayInfo, type RelayUser } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { Button } from '@share-doc/ui-kit/components/button'
import { Input } from '@share-doc/ui-kit/components/input'
import { Label } from '@share-doc/ui-kit/components/label'
import { Loader2, Mail } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useHost } from '../host-context'

export class RelayError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

/** 呼叫 Relay 的 API；失敗時丟出 RelayError（有 code）。 */
export async function relayApi<T>(host: Host, url: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T> {
  const r = await host.relayCall<T>(url, method, path, body)
  if (!r.ok) throw new RelayError(r.code, r.message)
  return r.data
}

/** 邀請連結：Relay 的 HTTP 位址 + /invite/<code>（Relay 在這個網址也有一頁說明）。 */
export function inviteLink(url: string, code: string): string {
  return `${relayOrigin(url)}/invite/${encodeURIComponent(code)}`
}

/**
 * 「加入工作區」輸入的東西：邀請連結（http(s)://…/invite/<code>）或 Relay 的 ws:// 位址。
 * 回傳同步要用的 ws 位址，以及邀請碼（有的話）。
 */
export function parseJoinInput(text: string): { url: string; code: string | null; key?: string } | null {
  const s = text.trim()
  if (!s) return null
  try {
    const u = new URL(s)
    const m = /^(.*)\/invite\/([^/]+)\/?$/.exec(u.pathname)
    if (m && (u.protocol === 'http:' || u.protocol === 'https:')) {
      const ws = `${u.protocol === 'https:' ? 'wss' : 'ws'}://${u.host}${m[1]}/sync`
      // 端對端加密的分享連結：#k= 後面是連結金鑰
      const key = /(?:^#|&)k=([A-Za-z0-9_-]+)/.exec(u.hash)?.[1]
      return { url: ws, code: decodeURIComponent(m[2]!), ...(key ? { key } : {}) }
    }
    if (u.protocol === 'ws:' || u.protocol === 'wss:') return { url: s, code: null }
  } catch {
    /* 不是網址 */
  }
  return null
}

/** 這台 Relay 目前登入的帳號（undefined = 還在查）。 */
export function useRelayUser(url: string | null): { user: RelayUser | null | undefined; refresh: () => void } {
  const { host } = useHost()
  const [user, setUser] = useState<RelayUser | null | undefined>(undefined)
  const [n, setN] = useState(0)
  useEffect(() => {
    if (!url) return setUser(null)
    let alive = true
    setUser(undefined)
    void host.relayAccount(url).then((u) => alive && setUser(u), () => alive && setUser(null))
    return () => {
      alive = false
    }
  }, [host, url, n])
  return { user, refresh: useCallback(() => setN((x) => x + 1), []) }
}

/**
 * 登入 / 註冊表單。Relay 還沒有帳號時直接是「建立管理員帳號」；只限邀請時註冊要填邀請碼（從邀請連結來的會自動帶入）。
 */
export function AuthForm({ url, invite, onDone }: { url: string; invite?: string | null; onDone: (user: RelayUser) => void }) {
  const t = useT()
  const { host } = useHost()
  const [info, setInfo] = useState<RelayInfo | null>(null)
  const [mode, setMode] = useState<'login' | 'register'>(invite ? 'register' : 'login')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [name, setName] = useState('')
  const [code, setCode] = useState(invite ?? '')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  /** 寄了登入連結，等使用者在信箱按下（magic link）。 */
  const [magic, setMagic] = useState<string | null>(null)
  const done = useRef(onDone)
  done.current = onDone
  useEffect(() => {
    if (!magic) return
    let alive = true
    const timer = setInterval(() => {
      void host.relayMagicPoll(url, magic).then((r) => {
        if (!alive) return
        if (r.ok && r.data) {
          alive = false
          setMagic(null)
          done.current(r.data)
        } else if (!r.ok) {
          setMagic(null)
          setError(r.message)
        }
      })
    }, 2000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [magic, host, url])
  const sendMagic = async () => {
    setBusy(true)
    setError('')
    const r = await host.relayMagicLink(url, email)
    setBusy(false)
    if (r.ok) setMagic(r.data)
    else setError(r.message)
  }

  // 位址改了（使用者還在打字、或從預設位址換成真正的）：上一個位址的資訊和錯誤都不算數
  const [infoError, setInfoError] = useState('')
  useEffect(() => {
    let alive = true
    setInfo(null)
    setInfoError('')
    setError('')
    void host.relayCall<RelayInfo>(url, 'GET', '/api').then((r) => {
      if (!alive) return
      if (r.ok) {
        setInfo(r.data)
        setMode(r.data.hasUsers ? (invite ? 'register' : 'login') : 'register')
      } else setInfoError(r.message)
    })
    return () => {
      alive = false
    }
  }, [host, url, invite])
  useEffect(() => setCode(invite ?? ''), [invite])

  const firstUser = info !== null && !info.hasUsers
  const needInvite = mode === 'register' && info?.registration === 'invite' && !firstUser
  const submit = async () => {
    setBusy(true)
    setError('')
    const inviteCode = parseJoinInput(code)?.code ?? code.trim()
    const r =
      mode === 'login'
        ? await host.relayLogin(url, email, password)
        : await host.relayRegister(url, { email, password, name: name.trim() || email.split('@')[0]!, invite: inviteCode || undefined })
    setBusy(false)
    if (r.ok) onDone(r.data)
    else setError(r.message)
  }

  let origin = url
  try {
    origin = relayOrigin(url)
  } catch {
    /* 顯示原本的字串 */
  }
  // 還不知道這台 Relay 有沒有帳號、要不要邀請（或連不上）：先不顯示表單
  //（避免先出現「登入」再跳成「建立管理員帳號」；連不上時表單也沒用）
  if (!info) {
    return (
      <div className="flex items-center gap-2 rounded-md border p-3 text-sm text-muted-foreground" data-testid="auth-form" data-ready="false">
        {infoError ? (
          <span className="text-destructive" role="alert" data-testid="auth-error">
            {infoError}
          </span>
        ) : (
          <>
            <Loader2 className="size-4 animate-spin" />
            {t('app.loading')}
          </>
        )}
      </div>
    )
  }
  return (
    <form
      className="flex flex-col gap-3 rounded-md border p-3"
      data-testid="auth-form"
      data-ready="true"
      data-mode={mode}
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <p className="text-sm font-medium">{firstUser ? t('account.createAdmin') : mode === 'login' ? t('account.loginTo', { origin }) : t('account.register')}</p>
      {firstUser && <p className="text-xs text-muted-foreground">{t('account.adminHint')}</p>}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="auth-email">{t('account.email')}</Label>
        <Input id="auth-email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} data-testid="auth-email" />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="auth-password">{t('account.password')}</Label>
        <Input
          id="auth-password"
          type="password"
          autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          data-testid="auth-password"
        />
      </div>
      {mode === 'register' && (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="auth-name">{t('account.name')}</Label>
          <Input id="auth-name" autoComplete="nickname" value={name} onChange={(e) => setName(e.target.value)} data-testid="auth-name" />
        </div>
      )}
      {needInvite && !invite && (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="auth-invite">{t('account.invite')}</Label>
          <Input id="auth-invite" value={code} onChange={(e) => setCode(e.target.value)} data-testid="auth-invite" />
          <p className="text-xs text-muted-foreground">{t('account.inviteHint')}</p>
        </div>
      )}
      {error && (
        <p className="text-sm text-destructive" role="alert" data-testid="auth-error">
          {error}
        </p>
      )}
      {magic && (
        <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status" data-testid="auth-magic-sent">
          <Loader2 className="size-4 animate-spin" />
          {t('account.magicSent', { email })}
        </p>
      )}
      {mode === 'login' && info.magicLink && !magic && (
        <Button type="button" variant="outline" size="sm" className="self-start" disabled={busy || !email.trim()} onClick={() => void sendMagic()} data-testid="auth-magic">
          <Mail />
          {t('account.magicLink')}
        </Button>
      )}
      <div className="flex items-center justify-between gap-2">
        {firstUser ? (
          <span />
        ) : (
          <Button type="button" variant="link" size="sm" className="px-0" onClick={() => setMode(mode === 'login' ? 'register' : 'login')} data-testid="auth-switch">
            {mode === 'login' ? t('account.toRegister') : t('account.toLogin')}
          </Button>
        )}
        <Button type="submit" size="sm" disabled={busy || !email.trim() || !password} data-testid="auth-submit">
          {mode === 'login' ? t('account.login') : firstUser ? t('account.createAdmin') : t('account.register')}
        </Button>
      </div>
    </form>
  )
}
