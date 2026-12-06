// 三種 AI 端點的請求格式和回應解析（純函式，不碰 Host）。規格見 docs/settings-and-ai-spec.md §2。
//
// - OpenAI 相容：`{base}/models`、`{base}/chat/completions`，`Authorization: Bearer`。base 通常已經包含 `/v1`
//   （OpenAI、Ollama 的 `http://localhost:11434/v1`、vLLM、LiteLLM…）。
// - Anthropic 相容：`{base}/v1/models`、`{base}/v1/messages`，`x-api-key` + `anthropic-version`。
//   版本用 2023-06-01：相容的伺服器普遍認得；我們送的最小請求不含任何跟新版差異有關的欄位。
//   從瀏覽器直接呼叫時要加 `anthropic-dangerous-direct-browser-access`（Web 版的 key 本來就在使用者自己的瀏覽器裡）。
// - Jev（TypeSafe 的決策模型）：`{base}/v1/systemone`、`{base}/v1/models`，`Authorization: Bearer`。
//   請求是 `{ model, state, questions }`，單選題的 `criteria` 是「選項鍵 → 說明」；回答有 `choice`、`confidence`、`probabilities`。
import type { AiRequest } from '@share-doc/host-api'
import type { ChatImageData } from './images'

export type GenerativeProtocol = 'openai' | 'anthropic'
export const GENERATIVE_PROTOCOLS: readonly GenerativeProtocol[] = ['openai', 'anthropic']

export const DEFAULT_BASE_URL: Record<GenerativeProtocol, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
}

/** 選協定時建議的模型（使用者可以改；抓得到模型清單時從清單選）。 */
export const SUGGESTED_MODEL: Record<GenerativeProtocol, string> = {
  openai: '',
  anthropic: 'claude-opus-5-5',
}

export const ANTHROPIC_VERSION = '2023-06-01'

export function joinUrl(base: string, path: string): string {
  return `${base.trim().replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`
}

export interface GenerativeTarget {
  protocol: GenerativeProtocol
  baseUrl: string
  model: string
}

function anthropicHeaders(browser: boolean): Record<string, string> {
  return { 'anthropic-version': ANTHROPIC_VERSION, ...(browser ? { 'anthropic-dangerous-direct-browser-access': 'true' } : {}) }
}

export function listModelsRequest(t: Pick<GenerativeTarget, 'protocol' | 'baseUrl'>, browser: boolean): AiRequest {
  return t.protocol === 'openai'
    ? { slot: 'generative', url: joinUrl(t.baseUrl, 'models'), method: 'GET', auth: 'bearer' }
    : { slot: 'generative', url: joinUrl(t.baseUrl, 'v1/models?limit=1000'), method: 'GET', auth: 'x-api-key', headers: anthropicHeaders(browser) }
}

/** 一則訊息、拿回文字的最小請求（測試連線、之後的生成功能用）。 */
export function chatRequest(t: GenerativeTarget, prompt: string, browser: boolean, maxTokens = 1024): AiRequest {
  if (t.protocol === 'openai') {
    return {
      slot: 'generative',
      url: joinUrl(t.baseUrl, 'chat/completions'),
      method: 'POST',
      auth: 'bearer',
      body: JSON.stringify({ model: t.model, messages: [{ role: 'user', content: prompt }], max_tokens: maxTokens }),
      timeoutMs: 120_000,
    }
  }
  return {
    slot: 'generative',
    url: joinUrl(t.baseUrl, 'v1/messages'),
    method: 'POST',
    auth: 'x-api-key',
    headers: anthropicHeaders(browser),
    body: JSON.stringify({ model: t.model, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] }),
    timeoutMs: 120_000,
  }
}

// ── 串流的對話（側邊的 AI 面板、懸浮視窗） ──

/** 模型要求呼叫的工具（`input` 是解析好的參數；模型給的參數不是 JSON 時是空物件）。 */
export interface ToolCall {
  id: string
  name: string
  input: Record<string, unknown>
}

export interface ToolResult {
  /** 對應的 ToolCall.id。 */
  id: string
  content: string
  isError?: boolean
}

/** 給模型的工具說明；`parameters` 是 JSON Schema（object）。 */
export interface ToolDef {
  name: string
  description: string
  parameters: Record<string, unknown>
}

/**
 * 對話的一則訊息。`tool` 是工具的結果（OpenAI 是 `role: "tool"` 的訊息，Anthropic 是使用者訊息裡的 `tool_result`）；
 * 助理的訊息可以帶 `toolCalls`（模型要求呼叫的工具）；使用者的訊息可以帶 `images`（圖片在文字前面）。
 */
export type ChatMessage =
  | { role: 'user'; content: string; images?: readonly ChatImageData[] }
  | { role: 'assistant'; content: string; toolCalls?: readonly ToolCall[] }
  | { role: 'tool'; results: readonly ToolResult[] }

export interface ChatInput {
  /** 系統提示（角色、目前頁面的內容）。 */
  system?: string
  messages: readonly ChatMessage[]
  /** 模型可以呼叫的工具（沒給就不送 `tools`）。 */
  tools?: readonly ToolDef[]
  /** `none`：有工具但這一輪不准呼叫（工具呼叫的輪數到了上限，要它直接回答）。 */
  toolChoice?: 'auto' | 'none'
}

function openaiMessages(messages: readonly ChatMessage[]): unknown[] {
  return messages.flatMap((m): unknown[] => {
    if (m.role === 'tool') return m.results.map((r) => ({ role: 'tool', tool_call_id: r.id, content: r.content }))
    if (m.role === 'assistant' && m.toolCalls?.length)
      return [
        {
          role: 'assistant',
          content: m.content || null,
          tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input) } })),
        },
      ]
    if (m.role === 'user' && m.images?.length)
      return [
        {
          role: 'user',
          content: [
            ...m.images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mime};base64,${i.data}` } })),
            ...(m.content.trim() ? [{ type: 'text', text: m.content }] : []),
          ],
        },
      ]
    return [{ role: m.role, content: m.content }]
  })
}

function anthropicMessages(messages: readonly ChatMessage[]): unknown[] {
  return messages.map((m) => {
    if (m.role === 'tool')
      return { role: 'user', content: m.results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.content, ...(r.isError ? { is_error: true } : {}) })) }
    if (m.role === 'assistant' && m.toolCalls?.length)
      return {
        role: 'assistant',
        // 空白的 text 區塊會被拒絕
        content: [...(m.content.trim() ? [{ type: 'text', text: m.content }] : []), ...m.toolCalls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: c.input }))],
      }
    if (m.role === 'user' && m.images?.length)
      return {
        role: 'user',
        content: [
          ...m.images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mime, data: i.data } })),
          ...(m.content.trim() ? [{ type: 'text', text: m.content }] : []),
        ],
      }
    return { role: m.role, content: m.content }
  })
}

function toolFields(protocol: GenerativeProtocol, input: ChatInput): Record<string, unknown> {
  if (!input.tools?.length) return {}
  if (protocol === 'openai')
    return {
      tools: input.tools.map((d) => ({ type: 'function', function: { name: d.name, description: d.description, parameters: d.parameters } })),
      ...(input.toolChoice === 'none' ? { tool_choice: 'none' } : {}),
    }
  return {
    tools: input.tools.map((d) => ({ name: d.name, description: d.description, input_schema: d.parameters })),
    ...(input.toolChoice === 'none' ? { tool_choice: { type: 'none' } } : {}),
  }
}

/**
 * Anthropic 相容的 `max_tokens` 是必填。串流沒有逾時的問題，給足夠的空間（太小回答會被截斷）；
 * 不用更大的值：自架的相容伺服器、舊一點的模型上限比較低，超過會直接被拒絕。被截斷時畫面上會提示。
 */
export const ANTHROPIC_STREAM_MAX_TOKENS = 16_000
/** 串流時「多久沒收到東西」算逾時（等第一個字可能要一陣子：模型在想、本機模型在載入）。 */
export const STREAM_IDLE_TIMEOUT_MS = 120_000

/**
 * 串流的對話請求（`stream: true`，回應是 SSE）。
 * OpenAI 相容不送 `max_tokens`（選填；各家模型上限不一樣，讓伺服器用自己的預設）。
 */
export function chatStreamRequest(t: GenerativeTarget, input: ChatInput, browser: boolean): AiRequest {
  const system = input.system?.trim()
  const tools = toolFields(t.protocol, input)
  if (t.protocol === 'openai') {
    const messages = openaiMessages(input.messages)
    return {
      slot: 'generative',
      url: joinUrl(t.baseUrl, 'chat/completions'),
      method: 'POST',
      auth: 'bearer',
      headers: { accept: 'text/event-stream' },
      body: JSON.stringify({ model: t.model, stream: true, messages: system ? [{ role: 'system', content: system }, ...messages] : messages, ...tools }),
      timeoutMs: STREAM_IDLE_TIMEOUT_MS,
    }
  }
  return {
    slot: 'generative',
    url: joinUrl(t.baseUrl, 'v1/messages'),
    method: 'POST',
    auth: 'x-api-key',
    headers: { ...anthropicHeaders(browser), accept: 'text/event-stream' },
    body: JSON.stringify({
      model: t.model,
      max_tokens: ANTHROPIC_STREAM_MAX_TOKENS,
      stream: true,
      ...(system ? { system } : {}),
      messages: anthropicMessages(input.messages),
      ...tools,
    }),
    timeoutMs: STREAM_IDLE_TIMEOUT_MS,
  }
}

/** 回答為什麼停下來（正常結束不用提示）：`length` 到了長度上限被截斷、`refusal` 模型拒絕回答。 */
export type ChatStop = 'length' | 'refusal'

export interface StreamDelta {
  /** 這一段新增的文字。 */
  text: string
  /** 串流裡回報的錯誤（例如伺服器過載）。 */
  error?: string
  stop?: ChatStop
  /** 伺服器說結束了（OpenAI 的 `[DONE]`、Anthropic 的 `message_stop`）。 */
  done?: boolean
}

/**
 * SSE 串流的解析器：把收到的原始文字一段一段餵進來（可能斷在一行的中間、一個字的中間由 Host 的解碼器處理），
 * 回傳這一段多出來的文字。兩種協定都是每個 `data:` 一行 JSON：
 * - OpenAI：`choices[0].delta.content`，最後是 `data: [DONE]`；`finish_reason: "length"` 是被截斷。
 *   工具呼叫在 `delta.tool_calls[]`（照 `index` 一段一段拼起來，`function.arguments` 是 JSON 字串的片段）。
 * - Anthropic：`content_block_delta` 的 `text_delta`（思考的 delta 不顯示）；`message_delta` 帶 `stop_reason`；`error` 事件。
 *   工具呼叫是 `content_block_start` 的 `tool_use` 區塊，參數是之後同一個 index 的 `input_json_delta`。
 *
 * 模型要求的工具呼叫在串流結束後用 `toolCalls()` 拿。
 */
export function createStreamParser(protocol: GenerativeProtocol): { push(chunk: string): StreamDelta; end(): StreamDelta; toolCalls(): ToolCall[] } {
  let buffer = ''
  /** index → 拼到一半的工具呼叫。 */
  const calls = new Map<number, { id: string; name: string; args: string }>()
  const call = (index: number) => {
    let c = calls.get(index)
    if (!c) calls.set(index, (c = { id: '', name: '', args: '' }))
    return c
  }
  const line = (raw: string, out: StreamDelta) => {
    const l = raw.replace(/\r$/, '')
    if (!l.startsWith('data:')) return
    const data = l.slice(5).trim()
    if (!data) return
    if (data === '[DONE]') {
      out.done = true
      return
    }
    const j = parse(data) as Record<string, unknown> | null
    if (!j) return
    const err = j.error as { message?: unknown } | string | undefined
    if (err) {
      out.error = (typeof err === 'object' && typeof err.message === 'string' && err.message) || (typeof err === 'string' ? err : JSON.stringify(err))
      return
    }
    if (protocol === 'openai') {
      type DeltaCall = { index?: unknown; id?: unknown; function?: { name?: unknown; arguments?: unknown } }
      const choice = (j.choices as { delta?: { content?: unknown; tool_calls?: unknown }; finish_reason?: unknown }[] | undefined)?.[0]
      const c = choice?.delta?.content
      if (typeof c === 'string') out.text += c
      else if (Array.isArray(c)) out.text += c.map((p: { text?: unknown }) => (typeof p?.text === 'string' ? p.text : '')).join('')
      const tc = choice?.delta?.tool_calls
      if (Array.isArray(tc))
        (tc as DeltaCall[]).forEach((d, i) => {
          const x = call(typeof d?.index === 'number' ? d.index : i)
          if (typeof d?.id === 'string' && d.id) x.id = d.id
          if (typeof d?.function?.name === 'string') x.name += d.function.name
          if (typeof d?.function?.arguments === 'string') x.args += d.function.arguments
        })
      if (choice?.finish_reason === 'length') out.stop = 'length'
      else if (choice?.finish_reason === 'content_filter') out.stop = 'refusal'
      return
    }
    const index = typeof j.index === 'number' ? j.index : 0
    if (j.type === 'content_block_start') {
      const b = j.content_block as { type?: unknown; id?: unknown; name?: unknown } | undefined
      if (b?.type === 'tool_use') Object.assign(call(index), { id: typeof b.id === 'string' ? b.id : '', name: typeof b.name === 'string' ? b.name : '' })
    } else if (j.type === 'content_block_delta') {
      const d = j.delta as { type?: unknown; text?: unknown; partial_json?: unknown } | undefined
      if (d?.type === 'text_delta' && typeof d.text === 'string') out.text += d.text
      else if (d?.type === 'input_json_delta' && typeof d.partial_json === 'string' && calls.has(index)) call(index).args += d.partial_json
    } else if (j.type === 'message_delta') {
      const reason = (j.delta as { stop_reason?: unknown } | undefined)?.stop_reason
      if (reason === 'max_tokens') out.stop = 'length'
      else if (reason === 'refusal') out.stop = 'refusal'
    } else if (j.type === 'message_stop') out.done = true
  }
  const drain = (final: boolean): StreamDelta => {
    const out: StreamDelta = { text: '' }
    const lines = buffer.split('\n')
    buffer = final ? '' : lines.pop()!
    for (const l of lines) line(l, out)
    return out
  }
  return {
    push(chunk) {
      buffer += chunk
      return drain(false)
    },
    /** 串流結束：最後一行沒有換行結尾也要處理。 */
    end: () => drain(true),
    toolCalls: () =>
      [...calls.entries()]
        .sort(([a], [b]) => a - b)
        .filter(([, c]) => c.name)
        .map(([i, c]) => ({ id: c.id || `call_${i}`, name: c.name, input: parseArgs(c.args) })),
  }
}

/** 工具的參數（JSON 字串）→ 物件；空的、壞掉的、不是物件的都當成空物件。 */
function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>
  if (typeof raw !== 'string' || !raw.trim()) return {}
  const v = parse(raw)
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

/** 不是串流的回應（伺服器不理 `stream: true`）裡的工具呼叫。 */
export function parseToolCalls(protocol: GenerativeProtocol, body: string): ToolCall[] {
  const j = parse(body) as Record<string, unknown> | null
  if (!j) return []
  if (protocol === 'openai') {
    const calls = (j.choices as { message?: { tool_calls?: unknown } }[] | undefined)?.[0]?.message?.tool_calls
    if (!Array.isArray(calls)) return []
    return (calls as { id?: unknown; function?: { name?: unknown; arguments?: unknown } }[])
      .filter((c) => typeof c?.function?.name === 'string' && c.function.name)
      .map((c, i) => ({ id: typeof c.id === 'string' && c.id ? c.id : `call_${i}`, name: c.function!.name as string, input: parseArgs(c.function!.arguments) }))
  }
  const content = j.content as { type?: unknown; id?: unknown; name?: unknown; input?: unknown }[] | undefined
  return (Array.isArray(content) ? content : [])
    .filter((b) => b?.type === 'tool_use' && typeof b.name === 'string' && b.name)
    .map((b, i) => ({ id: typeof b.id === 'string' && b.id ? b.id : `call_${i}`, name: b.name as string, input: parseArgs(b.input) }))
}

const parse = (body: string): unknown => {
  try {
    return JSON.parse(body)
  } catch {
    return null
  }
}

/** 模型清單：OpenAI、Anthropic 都是 `{ data: [{ id }] }`；也接受 `{ models: [...] }` 和字串陣列（各家自架的伺服器不一定一樣）。 */
export function parseModels(body: string): string[] {
  const j = parse(body) as { data?: unknown; models?: unknown } | unknown[] | null
  const list = Array.isArray(j) ? j : Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : []
  const ids = list
    .map((m) => (typeof m === 'string' ? m : m && typeof m === 'object' ? ((m as { id?: unknown; name?: unknown }).id ?? (m as { name?: unknown }).name) : null))
    .filter((x): x is string => typeof x === 'string' && x.length > 0)
  return [...new Set(ids)].sort()
}

/** 從生成模型的回應拿出文字。 */
export function parseChat(protocol: GenerativeProtocol, body: string): string {
  const j = parse(body) as Record<string, unknown> | null
  if (!j) return ''
  if (protocol === 'openai') {
    const choice = (j.choices as { message?: { content?: unknown } }[] | undefined)?.[0]
    const c = choice?.message?.content
    if (typeof c === 'string') return c
    return Array.isArray(c) ? c.map((p: { text?: unknown }) => (typeof p?.text === 'string' ? p.text : '')).join('') : ''
  }
  const content = j.content as { type?: string; text?: unknown }[] | undefined
  return (content ?? []).filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text as string).join('')
}

/** 錯誤回應裡給人看的訊息（各家都放在 `error.message` 或 `message`）。 */
export function errorMessage(status: number, body: string): string {
  const j = parse(body) as { error?: { message?: unknown } | string; message?: unknown; detail?: unknown } | null
  const m =
    (typeof j?.error === 'object' && typeof j.error?.message === 'string' && j.error.message) ||
    (typeof j?.error === 'string' && j.error) ||
    (typeof j?.message === 'string' && j.message) ||
    (typeof j?.detail === 'string' && j.detail) ||
    body.slice(0, 300)
  return status ? `HTTP ${status}${m ? `：${m}` : ''}` : m || '連不上'
}

// ── 決策模型 ──
//
// 功能端（自動分類…）只用 `ChoiceQuestion` → `ChoiceAnswer` 和 `DECISION[provider]` 的限制／價格，不碰任何一家的格式。
// 加一家供應商：`DecisionProvider` 加一個值、`DECISION` 補一項（漏了 typecheck 失敗）、i18n 的 `ai.decisionProviders`／`ai.decisionModelHints` 補名稱。

export type DecisionProvider = 'jev'

export interface DecisionTarget {
  provider: DecisionProvider
  baseUrl: string
  model: string
}

type DecisionEndpoint = Pick<DecisionTarget, 'baseUrl'>

export function jevModelsRequest(t: DecisionEndpoint): AiRequest {
  return { slot: 'decision', url: joinUrl(t.baseUrl, 'v1/models'), method: 'GET', auth: 'bearer' }
}

/** 單選題的題目名稱（模型看不到題目名稱，只看得到說明和選項）。 */
const QUESTION = 'label'

export interface ChoiceQuestion {
  /** 要判斷的內容。 */
  state: string
  instructions: string
  /** 選項鍵 → 說明（最多 `DECISION[provider].maxChoices` 個）。 */
  choices: Record<string, string>
}

export interface ChoiceAnswer {
  choice: string
  /** 0–1。每家（每一版）的信心值不能互相比較：自動套用的門檻是對著某一個模型調的。 */
  confidence: number
  probabilities: Record<string, number>
  /** 實際回答的模型版本（送 `jev-latest` 這種別名時會回傳真正的版本）。 */
  model: string
}

/** Jev 的單選題最多幾個選項。 */
const JEV_MAX_CHOICES = 255

export function jevChoiceRequest(t: Omit<DecisionTarget, 'provider'>, q: ChoiceQuestion): AiRequest {
  return {
    slot: 'decision',
    url: joinUrl(t.baseUrl, 'v1/systemone'),
    method: 'POST',
    auth: 'bearer',
    body: JSON.stringify({ model: t.model, state: q.state, questions: { [QUESTION]: { type: 'choice', instructions: q.instructions, criteria: q.choices } } }),
    timeoutMs: 30_000,
  }
}

export function parseJevChoice(body: string): ChoiceAnswer | null {
  const j = parse(body) as { model?: unknown; answers?: Record<string, { choice?: unknown; confidence?: unknown; probabilities?: unknown }> } | null
  const a = j?.answers?.[QUESTION]
  if (!a || typeof a.choice !== 'string') return null
  const probabilities: Record<string, number> = {}
  if (a.probabilities && typeof a.probabilities === 'object')
    for (const [k, v] of Object.entries(a.probabilities)) if (typeof v === 'number') probabilities[k] = v
  const confidence = typeof a.confidence === 'number' ? a.confidence : (probabilities[a.choice] ?? 0)
  return { choice: a.choice, confidence, probabilities, model: typeof j?.model === 'string' ? j.model : '' }
}

/** 一家決策模型供應商：預設值、限制、價格、請求格式和回應解析。 */
export interface DecisionAdapter {
  defaultBaseUrl: string
  /** 預設的模型版本。 */
  suggestedModel: string
  /** 單選題最多幾個選項。 */
  maxChoices: number
  /** 要判斷的內容最多送幾個字元。 */
  maxStateChars: number
  /** 每百萬輸入 tokens 的美元。只用來估算，以官方價格為準。 */
  usdPerMTok: number
  modelsRequest(t: DecisionEndpoint): AiRequest
  choiceRequest(t: DecisionTarget, q: ChoiceQuestion): AiRequest
  parseChoice(body: string): ChoiceAnswer | null
}

export const DECISION: Record<DecisionProvider, DecisionAdapter> = {
  jev: {
    defaultBaseUrl: 'https://api.typesafe.ai',
    // 釘住版本，不用 jev-latest：門檻是對著某一版調的，別名會移動
    suggestedModel: 'jev-1.14.0',
    maxChoices: JEV_MAX_CHOICES,
    // 預設每次請求上限 64k tokens，中文大約一字一 token，留空間給選項說明
    maxStateChars: 30_000,
    // 輸出免費
    usdPerMTok: 0.042,
    modelsRequest: jevModelsRequest,
    choiceRequest: jevChoiceRequest,
    parseChoice: parseJevChoice,
  },
}

export const DECISION_PROVIDERS = Object.keys(DECISION) as DecisionProvider[]

export const isDecisionProvider = (v: unknown): v is DecisionProvider => typeof v === 'string' && Object.hasOwn(DECISION, v)

export function decisionModelsRequest(t: Pick<DecisionTarget, 'provider' | 'baseUrl'>): AiRequest {
  return DECISION[t.provider].modelsRequest(t)
}

/** 單選題的請求。選項數量的檢查每家共用（至少兩個、不超過那一家的上限）。 */
export function decisionChoiceRequest(t: DecisionTarget, q: ChoiceQuestion): AiRequest {
  const n = Object.keys(q.choices).length
  const max = DECISION[t.provider].maxChoices
  if (n < 2) throw new Error('至少要有兩個選項')
  if (n > max) throw new Error(`選項最多 ${max} 個`)
  return DECISION[t.provider].choiceRequest(t, q)
}

export function parseDecisionChoice(provider: DecisionProvider, body: string): ChoiceAnswer | null {
  return DECISION[provider].parseChoice(body)
}
