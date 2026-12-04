// 筆記自動分類：把筆記（標題＋正文）和參加自動分類的標籤送給決策模型問一題單選題，
// 結果用 model 的 applyClassification 寫回工作區文件（門檻以上直接貼、以下當建議）。規格見 docs/settings-and-ai-spec.md §3.3–§3.6。
//
// - 只有設了決策模型 key、開著 App、可以編輯的裝置會跑；結果寫在工作區文件，其他成員照樣看得到。
// - 送之前看節點上的 `classified`：正文雜湊、模型版本、標籤清單版本都一樣就跳過，兩個成員都有 key 時不會重複送。
// - 自動觸發只對「自己剛編輯過的筆記」（useAutoClassify 只聽本機的編輯）。
import type { DocRegistry, Host } from '@share-doc/host-api'
import {
  applyClassification, contentHash, isInTrash, labelsRevision, needsClassification, NONE_CHOICE, readClassifySettings, readLabels, readNodeLabels, readTree,
  type ClassificationOutcome, type Label,
} from '@share-doc/model'
import type * as Y from 'yjs'
import { decideChoice } from './client'
import { DECISION, type ChoiceQuestion, type DecisionProvider, type DecisionTarget } from './protocols'

/** 正文太短不跑（字元數，不含空白）。 */
export const MIN_CONTENT_CHARS = 50
/** 停止輸入多久之後自動分類（毫秒）。 */
export const AUTO_DELAY_MS = 30_000

/** 參加自動分類的標籤（留一個選項給「都不符合」，超過那一家上限的不送）。 */
export function autoLabels(labels: readonly Label[], provider: DecisionProvider): Label[] {
  return labels.filter((l) => l.auto).slice(0, DECISION[provider].maxChoices - 1)
}

/** 要送的內容：標題＋正文，超過那一家的上限就截斷。 */
export function noteContent(title: string, body: string, provider: DecisionProvider): { text: string; truncated: boolean } {
  const full = title.trim() ? `# ${title.trim()}\n\n${body}` : body
  const max = DECISION[provider].maxStateChars
  return full.length > max ? { text: full.slice(0, max), truncated: true } : { text: full, truncated: false }
}

export function longEnough(body: string): boolean {
  return body.replace(/\s+/g, '').length >= MIN_CONTENT_CHARS
}

/** 單選題：每個參加自動分類的標籤一項（鍵是標籤 ID，說明是「名稱：說明」），再加上固定的「都不符合」。 */
export function buildQuestion(content: string, labels: readonly Label[], provider: DecisionProvider): ChoiceQuestion | null {
  const choices: Record<string, string> = {}
  for (const l of autoLabels(labels, provider)) choices[l.id] = l.description.trim() ? `${l.name}: ${l.description.trim()}` : l.name
  if (!Object.keys(choices).length) return null
  choices[NONE_CHOICE] = 'None of the above: the note does not clearly belong to any of the other labels'
  return { state: content, instructions: 'Which label best describes this note? Pick "none" unless one label clearly fits.', choices }
}

/** 估算 tokens（中文大約一字一 token、英文大約四個字元一 token，取保守的一字一 token）。 */
export const estimateTokens = (chars: number) => chars

/** 估算費用（美元）。只是估計，以那一家的官方價格為準。 */
export const estimateUsd = (chars: number, provider: DecisionProvider) => (estimateTokens(chars) / 1e6) * DECISION[provider].usdPerMTok

/** `busy`：這篇正在分類（上一次還沒回來），呼叫端晚一點再試，不然最新的內容會漏掉。 */
export type ClassifyResult = { outcome: ClassificationOutcome | 'unchanged' | 'too-short' | 'no-labels' | 'busy'; label?: string; confidence?: number }

const inFlight = new Set<string>()

/**
 * 分類一篇筆記。`force` = 內容沒變也重新送（手動的「重新分類」）。
 * 失敗時丟出錯誤（訊息給使用者看）。
 */
export async function classifyNote(
  host: Host,
  ws: Y.Doc,
  nodeId: string,
  noteDoc: Y.Doc,
  decision: DecisionTarget,
  opts: { force?: boolean } = {},
): Promise<ClassifyResult> {
  const node = readTree(ws).get(nodeId)
  if (!node || node.kind !== 'note') return { outcome: 'skipped' }
  const body = noteDoc.getText('body').toString()
  if (!longEnough(body)) return { outcome: 'too-short' }
  const labels = readLabels(ws)
  const { text } = noteContent(node.title, body, decision.provider)
  const question = buildQuestion(text, labels, decision.provider)
  if (!question) return { outcome: 'no-labels' }
  const hash = contentHash(text)
  const rev = labelsRevision(labels)
  const mark = readNodeLabels(ws, nodeId).classified
  if (!opts.force && !needsClassification(mark, hash, decision.model, rev)) return { outcome: 'unchanged' }
  if (inFlight.has(nodeId)) return { outcome: 'busy' }
  inFlight.add(nodeId)
  try {
    const answer = await decideChoice(host, decision, question)
    // 送出去的期間標籤清單可能被改了：applyClassification 會忽略已經不在的標籤
    const outcome = applyClassification(ws, nodeId, answer, { threshold: readClassifySettings(ws).threshold, mark: { hash, model: decision.model, rev } })
    return { outcome, label: labels.find((l) => l.id === answer.choice)?.name, confidence: answer.confidence }
  } finally {
    inFlight.delete(nodeId)
  }
}

/** 批次遇到正在自動分類的那篇時最多等幾次（每次 0.5 秒）。 */
const BUSY_RETRIES = 120

export interface BatchPlan {
  /** 要送的筆記 ID。 */
  ids: string[]
  /** 估計的輸入字元數。 */
  chars: number
}

/** 「分類需要分類的筆記」：找出內容、模型、標籤清單跟上次不一樣的筆記（`force` = 全部重新分類），估計 tokens。 */
export async function planBatch(
  registry: DocRegistry,
  ws: Y.Doc,
  decision: Pick<DecisionTarget, 'provider' | 'model'>,
  force: boolean,
  opts: { onProgress?: (checked: number, total: number) => void; signal?: { cancelled: boolean } } = {},
): Promise<BatchPlan> {
  const labels = readLabels(ws)
  const rev = labelsRevision(labels)
  const extra = Object.values(buildQuestion('', labels, decision.provider)?.choices ?? {}).join('').length
  const tree = readTree(ws)
  const plan: BatchPlan = { ids: [], chars: 0 }
  // 要打開每一篇才能算雜湊：上萬篇時要一段時間，回報進度、可以取消
  const notes = [...tree.values()].filter((n) => n.kind === 'note' && !isInTrash(tree, n.id))
  let checked = 0
  for (const n of notes) {
    if (opts.signal?.cancelled) break
    if (++checked % 50 === 0) opts.onProgress?.(checked, notes.length)
    const doc = await registry.acquire(n.id)
    try {
      const body = doc.getText('body').toString()
      if (!longEnough(body)) continue
      const { text } = noteContent(n.title, body, decision.provider)
      if (!force && !needsClassification(readNodeLabels(ws, n.id).classified, contentHash(text), decision.model, rev)) continue
      plan.ids.push(n.id)
      plan.chars += text.length + extra
    } finally {
      registry.release(n.id)
    }
  }
  return plan
}

export interface BatchResult {
  done: number
  failed: number
  errors: string[]
  /** 直接貼上標籤的篇數。 */
  applied: number
  /** 信心不夠、變成建議的篇數。 */
  suggested: number
  /** 沒有動的篇數：都不符合、已經貼著、被拿掉過、內容沒變。 */
  none: number
}

/** 依序分類（同時最多 `concurrency` 篇）；每篇做完呼叫 onProgress。單篇失敗不會中斷整批，最後回傳失敗的訊息。 */
export async function runBatch(
  host: Host,
  registry: DocRegistry,
  ws: Y.Doc,
  ids: readonly string[],
  decision: DecisionTarget,
  opts: { force?: boolean; concurrency?: number; onProgress?: (done: number, failed: number) => void; signal?: { cancelled: boolean } } = {},
): Promise<BatchResult> {
  let next = 0
  let done = 0
  let failed = 0
  const tally = { applied: 0, suggested: 0, none: 0 }
  const errors: string[] = []
  const worker = async () => {
    while (next < ids.length && !opts.signal?.cancelled) {
      const id = ids[next++]!
      const doc = await registry.acquire(id)
      try {
        // 正在自動分類的那篇：等它回來再送（批次的內容可能比較新）；請求最久 30 秒，等超過一分鐘就算失敗
        let tries = 0
        let r = await classifyNote(host, ws, id, doc, decision, { force: opts.force })
        while (r.outcome === 'busy') {
          if (++tries > BUSY_RETRIES || opts.signal?.cancelled) throw new Error('這篇一直在分類中，略過')
          await new Promise((r) => setTimeout(r, 500))
          r = await classifyNote(host, ws, id, doc, decision, { force: opts.force })
        }
        done++
        if (r.outcome === 'applied') tally.applied++
        else if (r.outcome === 'suggested') tally.suggested++
        else tally.none++
      } catch (e) {
        failed++
        if (errors.length < 5) errors.push(e instanceof Error ? e.message : String(e))
      } finally {
        registry.release(id)
        opts.onProgress?.(done, failed)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency ?? 2) }, worker))
  return { done, failed, errors, ...tally }
}
