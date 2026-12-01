// Relay 的帳號：登入、註冊、帶 token 呼叫 `/api/...`。桌面版（main process）和 Web 版共用；
// token 怎麼存由 Host 決定（桌面版用系統鑰匙圈加密，Web 版 localStorage），依 Relay 的位址分開存。
import { relayOrigin, type RegisterInput, type RelayResult, type RelayUser } from '@share-doc/host-api'

/** token 的儲存（key 是 relayOrigin）。 */
export interface TokenStore {
  get(origin: string): string | null
  set(origin: string, token: string | null): void
}

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export class RelayAccounts {
  /** 已經確認過的帳號（避免每次都打 /api/me）。 */
  private users = new Map<string, RelayUser>()
  private listeners = new Set<(origin: string) => void>()
  private readonly f: typeof fetch

  constructor(
    private readonly tokens: TokenStore,
    fetchImpl?: typeof fetch,
  ) {
    this.f = fetchImpl ?? ((...a) => fetch(...a))
  }

  /** 登入狀態改變（登入、登出、token 失效）：同步要用新的 token 重新連線。 */
  onChange(cb: (origin: string) => void) {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  private changed(origin: string) {
    for (const l of this.listeners) l(origin)
  }

  /** 這台 Relay 的 token（給 WebSocket 的 Auth 和 blob 的 HTTP 用）。 */
  token(url: string): string | null {
    try {
      return this.tokens.get(relayOrigin(url))
    } catch {
      return null
    }
  }

  private setToken(origin: string, token: string | null) {
    this.tokens.set(origin, token)
    this.users.delete(origin)
    this.changed(origin)
  }

  /** 送出請求；網路錯誤也變成 RelayResult。body 是 Uint8Array 時原樣送出（不是 JSON）。 */
  private async request<T>(url: string, method: Method, path: string, body: unknown, token: string | null): Promise<RelayResult<T>> {
    let origin: string
    try {
      origin = relayOrigin(url)
    } catch {
      return { ok: false, code: 'bad-url', message: 'Relay 位址不對' }
    }
    let res: Response
    try {
      res = await this.f(`${origin}${path}`, {
        method,
        headers: {
          ...(body === undefined ? {} : { 'Content-Type': body instanceof Uint8Array ? 'application/octet-stream' : 'application/json' }),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: body === undefined ? undefined : body instanceof Uint8Array ? (body as BodyInit) : JSON.stringify(body),
      })
    } catch (e) {
      return { ok: false, code: 'network', message: `連不上 Relay（${origin}）：${e instanceof Error ? e.message : String(e)}` }
    }
    const text = await res.text()
    let json: unknown = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      /* 不是 JSON（舊版 Relay、反向代理的錯誤頁） */
    }
    if (res.ok) return { ok: true, data: json as T }
    const err = (json ?? {}) as { error?: string; message?: string }
    if (res.status === 404 && !err.error) return { ok: false, code: 'old-relay', message: '這台 Relay 太舊，沒有帳號功能，請更新 sd-relay' }
    return { ok: false, code: err.error ?? `http-${res.status}`, message: err.message ?? `Relay 回應 ${res.status}` }
  }

  /** 目前登入的帳號；token 失效時清掉並回 null。網路錯誤時用上次確認過的。 */
  async account(url: string): Promise<RelayUser | null> {
    let origin: string
    try {
      origin = relayOrigin(url)
    } catch {
      return null
    }
    const token = this.tokens.get(origin)
    if (!token) return null
    const cached = this.users.get(origin)
    if (cached) return cached
    const r = await this.request<RelayUser>(url, 'GET', '/api/me', undefined, token)
    if (r.ok) {
      this.users.set(origin, r.data)
      return r.data
    }
    if (r.code === 'unauthorized') {
      this.setToken(origin, null)
      return null
    }
    return null
  }

  async login(url: string, email: string, password: string): Promise<RelayResult<RelayUser>> {
    return this.signIn(url, await this.request<{ token: string; user: RelayUser }>(url, 'POST', '/api/login', { email, password }, null))
  }

  async register(url: string, input: RegisterInput): Promise<RelayResult<RelayUser>> {
    return this.signIn(url, await this.request<{ token: string; user: RelayUser }>(url, 'POST', '/api/register', input, null))
  }

  private signIn(url: string, r: RelayResult<{ token: string; user: RelayUser }>): RelayResult<RelayUser> {
    if (!r.ok) return r
    const origin = relayOrigin(url)
    this.setToken(origin, r.data.token)
    this.users.set(origin, r.data.user)
    return { ok: true, data: r.data.user }
  }

  /** Magic link 登入要求的 poll（只放在這裡，UI 拿不到）。 */
  private magic = new Map<string, string>()

  /** 要求寄登入連結到這個 email，回傳之後詢問用的 ID。 */
  async magicStart(url: string, email: string): Promise<RelayResult<string>> {
    const r = await this.request<{ id: string; poll: string }>(url, 'POST', '/api/login/magic', { email }, null)
    if (!r.ok) return r
    this.magic.set(r.data.id, r.data.poll)
    return { ok: true, data: r.data.id }
  }

  /** 按了信裡的連結沒？按了就登入（記住 token），回傳帳號；還沒就是 null。 */
  async magicPoll(url: string, id: string): Promise<RelayResult<RelayUser | null>> {
    const poll = this.magic.get(id)
    if (!poll) return { ok: false, code: 'expired', message: '請重新要求登入連結' }
    const r = await this.request<{ pending: true } | { token: string; user: RelayUser }>(url, 'POST', '/api/login/magic/poll', { id, poll }, null)
    if (!r.ok) {
      if (r.code === 'expired') this.magic.delete(id)
      return r
    }
    if ('pending' in r.data) return { ok: true, data: null }
    this.magic.delete(id)
    return this.signIn(url, { ok: true, data: r.data })
  }

  async logout(url: string) {
    const token = this.token(url)
    if (token) await this.request(url, 'POST', '/api/logout', undefined, token)
    this.setToken(relayOrigin(url), null)
  }

  /** 帶 token 下載 `/api/...` 的二進位內容（例如工作區的備份）。 */
  async bytes(url: string, path: string): Promise<RelayResult<Uint8Array>> {
    if (!path.startsWith('/api')) return { ok: false, code: 'bad-path', message: '只能呼叫 /api 底下的路徑' }
    const token = this.token(url)
    let res: Response
    try {
      res = await this.f(`${relayOrigin(url)}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} })
    } catch (e) {
      return { ok: false, code: 'network', message: `連不上 Relay：${e instanceof Error ? e.message : String(e)}` }
    }
    if (res.ok) return { ok: true, data: new Uint8Array(await res.arrayBuffer()) }
    const err = ((await res.json().catch(() => null)) ?? {}) as { error?: string; message?: string }
    return { ok: false, code: err.error ?? `http-${res.status}`, message: err.message ?? `Relay 回應 ${res.status}` }
  }

  /** 帶 token 呼叫 API。回 unauthorized 時清掉 token（登入失效）。 */
  async call<T>(url: string, method: Method, path: string, body?: unknown): Promise<RelayResult<T>> {
    if (!path.startsWith('/api')) return { ok: false, code: 'bad-path', message: '只能呼叫 /api 底下的路徑' }
    const r = await this.request<T>(url, method, path, body, this.token(url))
    if (!r.ok && r.code === 'unauthorized' && this.token(url)) this.setToken(relayOrigin(url), null)
    return r
  }
}

/** 記憶體裡的 TokenStore（測試、還沒有持久化的地方用）。 */
export class MemoryTokens implements TokenStore {
  private m = new Map<string, string>()
  get(origin: string) {
    return this.m.get(origin) ?? null
  }
  set(origin: string, token: string | null) {
    if (token) this.m.set(origin, token)
    else this.m.delete(origin)
  }
}
