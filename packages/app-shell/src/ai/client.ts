// 透過 Host 呼叫 AI 端點（key 由 Host 放進去）。錯誤都轉成給人看的訊息（Error.message）。
import { AI_ABORTED, type AiRequest, type Host } from '@share-doc/host-api'
import {
  chatRequest, chatStreamRequest, createStreamParser, errorMessage, decisionChoiceRequest, decisionModelsRequest, listModelsRequest, parseChat, parseDecisionChoice, parseModels, parseToolCalls,
  type ChatInput, type ChatMessage, type ChatStop, type ChoiceAnswer, type ChoiceQuestion, type DecisionTarget, type GenerativeTarget, type ToolCall, type ToolDef,
} from './protocols'
import { parseSearch, searchRequest, type SearchResult, type SearchTarget } from './search'

async function send(host: Host, req: AiRequest): Promise<string> {
  const r = await host.aiRequest(req)
  if (r.status >= 200 && r.status < 300) return r.body
  throw new Error(errorMessage(r.status, r.body))
}

const browser = (host: Host) => host.platform === 'web'

export async function generativeModels(host: Host, t: Pick<GenerativeTarget, 'protocol' | 'baseUrl'>): Promise<string[]> {
  return parseModels(await send(host, listModelsRequest(t, browser(host))))
}

/** 送一則訊息，回傳模型的文字。 */
export async function generate(host: Host, t: GenerativeTarget, prompt: string, maxTokens?: number): Promise<string> {
  if (!t.model.trim()) throw new Error('還沒有設定模型')
  return parseChat(t.protocol, await send(host, chatRequest(t, prompt, browser(host), maxTokens)))
}

export interface StreamResult {
  /** 使用者按了停止（已經收到的文字保留）。 */
  aborted: boolean
  stop?: ChatStop
  /** 模型要求呼叫的工具（沒有就是空的）。 */
  toolCalls: ToolCall[]
}

/**
 * 串流的對話：每收到一段文字就呼叫 `onText`。失敗時丟出錯誤（訊息給使用者看）；中止不算失敗。
 * 不是 SSE 的回應（伺服器不理 `stream: true`，直接回整包 JSON）也接受：當成一次給完的回答。
 */
export async function streamChat(host: Host, t: GenerativeTarget, input: ChatInput, onText: (text: string) => void, signal?: AbortSignal): Promise<StreamResult> {
  if (!t.model.trim()) throw new Error('還沒有設定模型')
  const parser = createStreamParser(t.protocol)
  let raw = ''
  let got = false
  let stop: ChatStop | undefined
  let error: string | undefined
  const take = (d: ReturnType<typeof parser.push>) => {
    if (d.text) {
      got = true
      onText(d.text)
    }
    if (d.stop) stop = d.stop
    if (d.error) error = d.error
  }
  const r = await host.aiStream(
    chatStreamRequest(t, input, browser(host)),
    (chunk) => {
      // 留著開頭一小段：萬一不是 SSE，最後整包當 JSON 解析
      if (!got && raw.length < 4_000_000) raw += chunk
      take(parser.push(chunk))
    },
    signal,
  )
  take(parser.end())
  if (signal?.aborted || (r.status === 0 && r.body === AI_ABORTED)) return { aborted: true, stop, toolCalls: [] }
  if (r.status < 200 || r.status >= 300) throw new Error(errorMessage(r.status, r.body))
  if (error) throw new Error(error)
  let toolCalls = parser.toolCalls()
  if (!got && !toolCalls.length) {
    const whole = parseChat(t.protocol, raw)
    if (whole) onText(whole)
    toolCalls = parseToolCalls(t.protocol, raw)
  }
  return { aborted: false, stop, toolCalls }
}

/** 一個工具：給模型的說明，和實際執行（回傳給模型看的文字；失敗時丟出錯誤，訊息會交給模型）。 */
export interface ToolHandler {
  def: ToolDef
  run(input: Record<string, unknown>, ctx: { call: ToolCall; signal?: AbortSignal }): Promise<string>
}

/** 一次回答裡最多呼叫幾輪工具（`chatWithTools` 的 `maxRounds` 可以改）；到了上限就要模型直接回答（`tool_choice: none`）。 */
export const MAX_TOOL_ROUNDS = 5

/**
 * 可以呼叫工具的對話：模型要求呼叫工具時執行、把結果交回去，再串流下一輪，直到模型直接回答。
 * 每一輪的文字都交給 `onText`（兩輪之間補一個空行）；`onTool` 在每個工具開始（result 是 undefined）和結束時呼叫。
 */
export async function chatWithTools(
  host: Host,
  t: GenerativeTarget,
  input: ChatInput,
  tools: readonly ToolHandler[],
  onText: (text: string) => void,
  onTool?: (call: ToolCall, result?: { content: string; isError: boolean }) => void,
  signal?: AbortSignal,
  maxRounds = MAX_TOOL_ROUNDS,
): Promise<StreamResult> {
  if (!tools.length) return streamChat(host, t, input, onText, signal)
  const byName = new Map(tools.map((h) => [h.def.name, h]))
  const defs = tools.map((h) => h.def)
  const messages: ChatMessage[] = [...input.messages]
  let written = ''
  for (let round = 0; ; round++) {
    const last = round >= maxRounds
    let text = ''
    let first = true
    const r = await streamChat(
      host,
      t,
      { system: input.system, messages, tools: defs, ...(last ? { toolChoice: 'none' as const } : {}) },
      (delta) => {
        if (first && written && !written.endsWith('\n\n')) onText(written.endsWith('\n') ? '\n' : '\n\n')
        first = false
        text += delta
        written += delta
        onText(delta)
      },
      signal,
    )
    if (r.aborted || !r.toolCalls.length || last) return r
    messages.push({ role: 'assistant', content: text, toolCalls: r.toolCalls })
    const results = []
    for (const call of r.toolCalls) {
      onTool?.(call)
      const h = byName.get(call.name)
      let result: { content: string; isError: boolean }
      try {
        if (!h) throw new Error(`Unknown tool: ${call.name}`)
        result = { content: await h.run(call.input, { call, signal }), isError: false }
      } catch (e) {
        result = { content: `Error: ${e instanceof Error ? e.message : String(e)}`, isError: true }
      }
      if (signal?.aborted) return { aborted: true, toolCalls: [] }
      onTool?.(call, result)
      results.push({ id: call.id, ...result })
    }
    messages.push({ role: 'tool', results })
  }
}

/** 用搜尋引擎搜尋網路。 */
export async function webSearch(host: Host, t: SearchTarget, query: string): Promise<SearchResult[]> {
  if (!query.trim()) throw new Error('搜尋的關鍵字是空的')
  return parseSearch(t.engine, await send(host, searchRequest(t, query)), t.maxResults)
}

export async function decisionModels(host: Host, t: Pick<DecisionTarget, 'provider' | 'baseUrl'>): Promise<string[]> {
  return parseModels(await send(host, decisionModelsRequest(t)))
}

/** 問決策模型一題單選題。 */
export async function decideChoice(host: Host, t: DecisionTarget, q: ChoiceQuestion): Promise<ChoiceAnswer> {
  if (!t.model.trim()) throw new Error('還沒有設定模型版本')
  const body = await send(host, decisionChoiceRequest(t, q))
  const a = parseDecisionChoice(t.provider, body)
  if (!a) throw new Error(`看不懂回應：${body.slice(0, 200)}`)
  return a
}
