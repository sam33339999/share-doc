// 留言：存在頁面自己的 Y.Doc 的 `comments`，跟正文一起同步、一起加密。設計見 docs/architecture.md 4.5。
//
// comments: Y.Map<討論串 ID, Y.Map>
//   quote: string            留言當時選取的原文
//   start / end: Uint8Array  Y.RelativePosition（正文被改了也跟著移動）
//   created: number
//   resolved: { by, at } | null
//   messages: Y.Array<CommentMessage>（JSON；改一則 = 同一個位置刪掉再插入）
import * as Y from 'yjs'
import { newId } from './ids'

export const COMMENTS_KEY = 'comments'
const BODY = 'body'

export interface CommentAuthor {
  /** Relay 帳號的 ID；沒有帳號是空字串。 */
  id: string
  /** 留言當時的顯示名稱。 */
  name: string
}

export interface CommentMessage {
  id: string
  author: CommentAuthor
  text: string
  at: number
  /** 最後修改的時間。 */
  edited?: number
}

export interface CommentThread {
  id: string
  quote: string
  created: number
  resolved: { by: CommentAuthor; at: number } | null
  messages: CommentMessage[]
  /** 現在在正文裡的範圍；原文被整段刪掉時是 null。 */
  range: { from: number; to: number } | null
}

export const commentsMap = (doc: Y.Doc) => doc.getMap<Y.Map<unknown>>(COMMENTS_KEY)

/** 選取範圍 → 兩個相對位置：開頭往右黏、結尾往左黏（在邊緣打字不會被算進去）。 */
function anchor(text: Y.Text, from: number, to: number) {
  return {
    start: Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, from, 0)),
    end: Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, to, -1)),
  }
}

function absolute(doc: Y.Doc, bytes: unknown): number | null {
  if (!(bytes instanceof Uint8Array)) return null
  try {
    return Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(bytes), doc)?.index ?? null
  } catch {
    return null
  }
}

/** 新的討論串：`from`–`to` 是正文裡選取的範圍。回傳討論串 ID。 */
export function addThread(doc: Y.Doc, input: { from: number; to: number; author: CommentAuthor; text: string; at?: number }): string {
  const body = doc.getText(BODY)
  const from = Math.max(0, Math.min(input.from, body.length))
  const to = Math.max(from, Math.min(input.to, body.length))
  const id = newId()
  const at = input.at ?? Date.now()
  doc.transact(() => {
    const t = new Y.Map<unknown>()
    const { start, end } = anchor(body, from, to)
    t.set('quote', body.toString().slice(from, to))
    t.set('start', start)
    t.set('end', end)
    t.set('created', at)
    t.set('resolved', null)
    const messages = new Y.Array<CommentMessage>()
    messages.push([{ id: newId(), author: input.author, text: input.text, at }])
    t.set('messages', messages)
    commentsMap(doc).set(id, t)
  })
  return id
}

const messagesOf = (doc: Y.Doc, threadId: string) => commentsMap(doc).get(threadId)?.get('messages') as Y.Array<CommentMessage> | undefined

/** 回覆。回傳留言 ID；討論串不存在時是 null。 */
export function addReply(doc: Y.Doc, threadId: string, input: { author: CommentAuthor; text: string; at?: number }): string | null {
  const messages = messagesOf(doc, threadId)
  if (!messages) return null
  const id = newId()
  messages.push([{ id, author: input.author, text: input.text, at: input.at ?? Date.now() }])
  return id
}

/** 改一則留言的內容。 */
export function editMessage(doc: Y.Doc, threadId: string, messageId: string, text: string, at = Date.now()): boolean {
  const messages = messagesOf(doc, threadId)
  const i = messages?.toArray().findIndex((m) => m.id === messageId) ?? -1
  if (!messages || i < 0) return false
  const old = messages.get(i)
  doc.transact(() => {
    messages.delete(i, 1)
    messages.insert(i, [{ ...old, text, edited: at }])
  })
  return true
}

/** 刪掉一則留言；刪到沒有留言時整個討論串一起刪掉。 */
export function deleteMessage(doc: Y.Doc, threadId: string, messageId: string): boolean {
  const messages = messagesOf(doc, threadId)
  const i = messages?.toArray().findIndex((m) => m.id === messageId) ?? -1
  if (!messages || i < 0) return false
  doc.transact(() => {
    messages.delete(i, 1)
    if (messages.length === 0) commentsMap(doc).delete(threadId)
  })
  return true
}

export function deleteThread(doc: Y.Doc, threadId: string): boolean {
  const map = commentsMap(doc)
  if (!map.has(threadId)) return false
  map.delete(threadId)
  return true
}

/** 標成已解決（`by` 是誰解決的）或重新打開（null）。 */
export function setResolved(doc: Y.Doc, threadId: string, by: CommentAuthor | null, at = Date.now()): boolean {
  const t = commentsMap(doc).get(threadId)
  if (!t) return false
  t.set('resolved', by ? { by, at } : null)
  return true
}

function readThread(doc: Y.Doc, id: string, t: Y.Map<unknown>): CommentThread {
  const from = absolute(doc, t.get('start'))
  const to = absolute(doc, t.get('end'))
  const quote = String(t.get('quote') ?? '')
  // 原文被整段刪掉：開頭追上結尾（本來就是空範圍的不算）
  const range = from === null || to === null || (to <= from && quote) ? null : { from, to: Math.max(from, to) }
  const resolved = t.get('resolved') as CommentThread['resolved'] | undefined
  return {
    id,
    quote,
    created: Number(t.get('created') ?? 0),
    resolved: resolved ?? null,
    messages: ((t.get('messages') as Y.Array<CommentMessage> | undefined)?.toArray() ?? []).slice(),
    range,
  }
}

/** 所有討論串：依在正文裡的位置排（原文被刪掉的放最後），同一個位置依建立時間。 */
export function readThreads(doc: Y.Doc): CommentThread[] {
  const out: CommentThread[] = []
  commentsMap(doc).forEach((t, id) => {
    if (t instanceof Y.Map) out.push(readThread(doc, id, t))
  })
  const pos = (t: CommentThread) => t.range?.from ?? Number.MAX_SAFE_INTEGER
  return out.sort((a, b) => pos(a) - pos(b) || a.created - b.created || (a.id < b.id ? -1 : 1))
}

/** 留言裡提到的人：`@名稱`，名稱比對不分大小寫，比較長的名稱先比（「王小明」不會被當成「王小」）。 */
export function findMentions<T extends { name: string }>(text: string, people: T[]): T[] {
  const sorted = [...people].filter((p) => p.name.trim()).sort((a, b) => b.name.length - a.name.length)
  const lower = text.toLocaleLowerCase()
  const out: T[] = []
  for (let i = lower.indexOf('@'); i !== -1; i = lower.indexOf('@', i + 1)) {
    const rest = lower.slice(i + 1)
    const p = sorted.find((x) => rest.startsWith(x.name.trim().toLocaleLowerCase()))
    if (p && !out.includes(p)) out.push(p)
  }
  return out
}
