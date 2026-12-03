// 透過 Host 呼叫 AI 端點（key 由 Host 放進去）。錯誤都轉成給人看的訊息（Error.message）。
import type { AiRequest, Host } from '@share-doc/host-api'
import {
  chatRequest, errorMessage, jevChoiceRequest, jevModelsRequest, listModelsRequest, parseChat, parseJevChoice, parseModels,
  type ChoiceAnswer, type ChoiceQuestion, type DecisionTarget, type GenerativeTarget,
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
