// AI 連線的請求（生成模型、決策模型）。API key 只放在 Host 端：UI 送出「要打哪個網址、怎麼認證」，
// Host 自己把 key 放進標頭再送出，UI 永遠拿不到 key。規格見 docs/settings-and-ai-spec.md §2.3。
//
// 桌面版在 main process 送（沒有跨來源的問題），Web 版從瀏覽器直接送（伺服器要允許跨來源）。

/** 哪一組連線的 key：生成模型（OpenAI／Anthropic 相容）或決策模型（Jev）。 */
export type AiSlot = 'generative' | 'decision'
export const AI_SLOTS: readonly AiSlot[] = ['generative', 'decision']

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

/** `status` 是 0 代表根本沒連上（網路、跨來源、逾時），`body` 是錯誤訊息。 */
export interface AiResponse {
  status: number
  body: string
}

/** 機密存放裡的 key 名稱。 */
export const aiKeyName = (slot: AiSlot) => `ai-key:${slot}`

export function isAiSlot(v: unknown): v is AiSlot {
  return v === 'generative' || v === 'decision'
}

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

/** 送出請求（Host 共用）：把 key 放進標頭。不會丟出錯誤：連不上時回傳 status 0。 */
export async function performAiRequest(req: AiRequest, key: string | null, fetchImpl: typeof fetch = fetch): Promise<AiResponse> {
  const r = validateAiRequest(req)
  const headers: Record<string, string> = { ...r.headers }
  if (r.body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json'
  if (key && r.auth === 'bearer') headers.authorization = `Bearer ${key}`
  if (key && r.auth === 'x-api-key') headers['x-api-key'] = key
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), r.timeoutMs)
  try {
    const res = await fetchImpl(r.url, { method: r.method, headers, body: r.body, signal: ctrl.signal })
    const text = await res.text()
    return { status: res.status, body: text.length > MAX_BODY ? text.slice(0, MAX_BODY) : text }
  } catch (e) {
    const msg = ctrl.signal.aborted ? `逾時（${Math.round(r.timeoutMs! / 1000)} 秒）` : e instanceof Error ? e.message : String(e)
    return { status: 0, body: msg }
  } finally {
    clearTimeout(timer)
  }
}
