// AI 連線的請求（生成模型、決策模型）。API key 只放在 Host 端：UI 送出「要打哪個網址、怎麼認證」，
// Host 自己把 key 放進標頭再送出，UI 永遠拿不到 key。規格見 docs/settings-and-ai-spec.md §2.3。
//
// 每一組連線在 Host 端記著「授權的來源」（儲存連線時的 Base URL 的 origin）和 key：
// - 請求只能送到授權的來源，key 也只會送到那裡。換了 Base URL 要重新儲存連線；換到別的來源時舊的 key 會被丟掉，
//   不會被帶到新的伺服器（使用者換成第三方代理、或 renderer 被注入程式碼，都拿不到原本的 key）。
// - 不跟隨轉址（redirect: 'error'），key 不會被轉到別的地方。
// - 桌面版在 main process 送（沒有跨來源的限制），所以不能讓它變成能打任意網址的代理：沒授權的來源一律拒絕。
//
// Web 版從瀏覽器直接送（伺服器要允許跨來源）。

/** 網路搜尋引擎（AI 對話的工具呼叫用）。每一種各自存一組連線，換引擎不用重新輸入 key。 */
export type SearchEngine = 'exa' | 'tavily' | 'searxng' | 'deepseek'
export const SEARCH_ENGINES: readonly SearchEngine[] = ['exa', 'tavily', 'searxng', 'deepseek']

/** 哪一組連線的 key：生成模型（OpenAI／Anthropic 相容）、決策模型（Jev）、各個搜尋引擎。 */
export type AiSlot = 'generative' | 'decision' | `search-${SearchEngine}`
export const AI_SLOTS: readonly AiSlot[] = ['generative', 'decision', ...SEARCH_ENGINES.map((e) => `search-${e}` as const)]

export const searchSlot = (engine: SearchEngine): AiSlot => `search-${engine}`

/** key 怎麼放進請求：`Authorization: Bearer`、`x-api-key`，或不放（本機自架常常不需要 key）。 */
export type AiAuth = 'bearer' | 'x-api-key' | 'none'

export interface AiRequest {
  slot: AiSlot
  /** 完整網址（http 或 https）。 */
  url: string
  method: 'GET' | 'POST'
  auth: AiAuth
  /** 其他標頭（不能自己帶 Authorization、x-api-key，會被拿掉）。 */
  headers?: Record<string, string>
  /** JSON 字串。 */
  body?: string
  /** 逾時（毫秒），預設 30 秒，最多 2 分鐘。 */
  timeoutMs?: number
}

/** `status` 是 0 代表根本沒連上（網路、跨來源、逾時、來源沒授權），`body` 是錯誤訊息。 */
export interface AiResponse {
  status: number
  body: string
}

/** 給 UI 看的連線資訊（不含 key）。 */
export interface AiConnectionInfo {
  /** 授權的來源（例如 `https://api.typesafe.ai`）。 */
  origin: string
  hasKey: boolean
}

/** Host 端存的連線（機密存放裡是 JSON）。 */
export interface StoredAiConnection {
  origin: string
  key: string
}

/** 機密存放裡的名稱。 */
export const aiKeyName = (slot: AiSlot) => `ai-key:${slot}`

/** Base URL 的來源（只接受 http、https）；不合法時丟出錯誤。 */
export function aiOrigin(baseUrl: string): string {
  let u: URL
  try {
    u = new URL(baseUrl.trim())
  } catch {
    throw new TypeError(`不是網址：${baseUrl}`)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new TypeError('網址要以 http:// 或 https:// 開頭')
  return u.origin
}

export function decodeAiConnection(raw: string | null): StoredAiConnection | null {
  if (!raw) return null
  try {
    const j = JSON.parse(raw) as Partial<StoredAiConnection>
    return typeof j.origin === 'string' && typeof j.key === 'string' ? { origin: j.origin, key: j.key } : null
  } catch {
    return null
  }
}

/**
 * 儲存連線：`key` 有值就換成新的；沒給（null 或空白）時，同一個來源保留原本的 key，換了來源就不帶 key
 * （舊的 key 不能被送到新的伺服器）。
 */
export function nextAiConnection(prev: StoredAiConnection | null, baseUrl: string, key: string | null): StoredAiConnection {
  const origin = aiOrigin(baseUrl)
  const k = key?.trim() ?? ''
  if (k) return { origin, key: k }
  return { origin, key: prev && prev.origin === origin ? prev.key : '' }
}

export const aiConnectionInfo = (c: StoredAiConnection | null): AiConnectionInfo | null => (c ? { origin: c.origin, hasKey: !!c.key } : null)

export function isAiSlot(v: unknown): v is AiSlot {
  return (AI_SLOTS as readonly unknown[]).includes(v)
}

/** 請求的來源跟儲存的連線不一樣（UI 依這個字串提示「先儲存連線」）。 */
export const NOT_AUTHORIZED = '這個位址還沒儲存連線：請先在設定按「儲存連線」'

const DEFAULT_TIMEOUT = 30_000
const MAX_TIMEOUT = 120_000
/** 回應最多讀多少字（模型清單可能很長，但不需要無限）。 */
const MAX_BODY = 4 * 1024 * 1024

/** 檢查並整理請求（Electron 的 IPC 也用這個檢查 renderer 傳來的參數）；不合法時丟出錯誤。 */
export function validateAiRequest(r: unknown): AiRequest {
  const x = r as Partial<AiRequest> | null
  if (!x || typeof x !== 'object') throw new TypeError('請求格式不對')
  if (!isAiSlot(x.slot)) throw new TypeError('slot 不對')
  if (typeof x.url !== 'string') throw new TypeError('url 必須是字串')
  let u: URL
  try {
    u = new URL(x.url)
  } catch {
    throw new TypeError(`不是網址：${x.url}`)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new TypeError('網址要以 http:// 或 https:// 開頭')
  if (x.method !== 'GET' && x.method !== 'POST') throw new TypeError('method 只能是 GET 或 POST')
  if (x.auth !== 'bearer' && x.auth !== 'x-api-key' && x.auth !== 'none') throw new TypeError('auth 不對')
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(x.headers ?? {})) {
    if (typeof v !== 'string') throw new TypeError(`標頭 ${k} 必須是字串`)
    if (/^(authorization|x-api-key|cookie|host)$/i.test(k)) continue
    headers[k] = v
  }
  if (x.body !== undefined && typeof x.body !== 'string') throw new TypeError('body 必須是字串')
  const timeoutMs = typeof x.timeoutMs === 'number' && x.timeoutMs > 0 ? Math.min(x.timeoutMs, MAX_TIMEOUT) : DEFAULT_TIMEOUT
  return { slot: x.slot, url: u.toString(), method: x.method, auth: x.auth, headers, body: x.body, timeoutMs }
}

/** 送出請求（Host 共用）：只送到授權的來源，把 key 放進標頭。不會丟出錯誤：連不上、沒授權時回傳 status 0。 */
export async function performAiRequest(req: AiRequest, conn: StoredAiConnection | null, fetchImpl: typeof fetch = fetch): Promise<AiResponse> {
  const r = validateAiRequest(req)
  if (!conn || new URL(r.url).origin !== conn.origin) return { status: 0, body: NOT_AUTHORIZED }
  const key = conn.key
  const headers: Record<string, string> = { ...r.headers }
  if (r.body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json'
  if (key && r.auth === 'bearer') headers.authorization = `Bearer ${key}`
  if (key && r.auth === 'x-api-key') headers['x-api-key'] = key
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), r.timeoutMs)
  try {
    const res = await fetchImpl(r.url, { method: r.method, headers, body: r.body, signal: ctrl.signal, redirect: 'error' })
    const text = await res.text()
    return { status: res.status, body: text.length > MAX_BODY ? text.slice(0, MAX_BODY) : text }
  } catch (e) {
    const msg = ctrl.signal.aborted ? `逾時（${Math.round(r.timeoutMs! / 1000)} 秒）` : e instanceof Error ? e.message : String(e)
    return { status: 0, body: msg }
  } finally {
    clearTimeout(timer)
  }
}

/** 串流被呼叫端中止（使用者按了停止）。 */
export const AI_ABORTED = '已中止'

/**
 * 送出請求，回應一邊收一邊交給 `onChunk`（原始的文字，SSE 由 UI 端解析）。規則跟 performAiRequest 一樣：只送到授權的來源、
 * 不跟隨轉址。逾時算的是「多久沒有收到東西」（等標頭、等下一段），不是整個回應的時間：長的回答可以一直串流下去。
 *
 * 回傳：2xx 時 `body` 是空的（內容都已經交給 onChunk）；其他狀態碼時 `body` 是錯誤內容，不會呼叫 onChunk；
 * 連不上、沒授權、中止、收到一半斷線時 status 是 0。
 */
export async function performAiStream(
  req: AiRequest,
  conn: StoredAiConnection | null,
  onChunk: (text: string) => void,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<AiResponse> {
  const r = validateAiRequest(req)
  if (!conn || new URL(r.url).origin !== conn.origin) return { status: 0, body: NOT_AUTHORIZED }
  if (signal?.aborted) return { status: 0, body: AI_ABORTED }
  const key = conn.key
  const headers: Record<string, string> = { ...r.headers }
  if (r.body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json'
  if (key && r.auth === 'bearer') headers.authorization = `Bearer ${key}`
  if (key && r.auth === 'x-api-key') headers['x-api-key'] = key
  const ctrl = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      timedOut = true
      ctrl.abort()
    }, r.timeoutMs)
  }
  const onAbort = () => ctrl.abort()
  signal?.addEventListener('abort', onAbort)
  arm()
  try {
    const res = await fetchImpl(r.url, { method: r.method, headers, body: r.body, signal: ctrl.signal, redirect: 'error' })
    if (res.status < 200 || res.status >= 300 || !res.body) {
      const text = await res.text()
      // 2xx 但拿不到串流（很舊的執行環境）：整段當成一塊
      if (res.status >= 200 && res.status < 300) {
        if (text) onChunk(text)
        return { status: res.status, body: '' }
      }
      return { status: res.status, body: text.length > MAX_BODY ? text.slice(0, MAX_BODY) : text }
    }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    for (;;) {
      arm()
      const { done, value } = await reader.read()
      if (done) break
      const text = decoder.decode(value, { stream: true })
      if (text) onChunk(text)
    }
    const rest = decoder.decode()
    if (rest) onChunk(rest)
    return { status: res.status, body: '' }
  } catch (e) {
    const msg = signal?.aborted ? AI_ABORTED : timedOut ? `逾時（${Math.round(r.timeoutMs! / 1000)} 秒沒有回應）` : e instanceof Error ? e.message : String(e)
    return { status: 0, body: msg }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}
