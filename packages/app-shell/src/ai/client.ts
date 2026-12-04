// 透過 Host 呼叫 AI 端點（key 由 Host 放進去）。錯誤都轉成給人看的訊息（Error.message）。
import { AI_ABORTED, type AiRequest, type Host } from '@share-doc/host-api'
import {
  chatRequest, chatStreamRequest, createStreamParser, errorMessage, jevChoiceRequest, jevModelsRequest, listModelsRequest, parseChat, parseJevChoice, parseModels,
  type ChatInput, type ChatStop, type ChoiceAnswer, type ChoiceQuestion, type DecisionTarget, type GenerativeTarget,
} from './protocols'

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
  if (signal?.aborted || (r.status === 0 && r.body === AI_ABORTED)) return { aborted: true, stop }
  if (r.status < 200 || r.status >= 300) throw new Error(errorMessage(r.status, r.body))
  if (error) throw new Error(error)
  if (!got) {
    const whole = parseChat(t.protocol, raw)
    if (whole) onText(whole)
  }
  return { aborted: false, stop }
}

export async function decisionModels(host: Host, t: Pick<DecisionTarget, 'baseUrl'>): Promise<string[]> {
  return parseModels(await send(host, jevModelsRequest(t)))
}

/** 問決策模型一題單選題。 */
export async function decideChoice(host: Host, t: DecisionTarget, q: ChoiceQuestion): Promise<ChoiceAnswer> {
  if (!t.model.trim()) throw new Error('還沒有設定模型版本')
  const body = await send(host, jevChoiceRequest(t, q))
  const a = parseJevChoice(body)
  if (!a) throw new Error(`看不懂回應：${body.slice(0, 200)}`)
  return a
}
