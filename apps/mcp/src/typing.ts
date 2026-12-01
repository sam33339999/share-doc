// 把文字一段一段打進 Y.Text，同時更新 awareness 的游標，App 裡看起來就像有人在打字。
import * as Y from 'yjs'
import type { Awareness } from 'y-protocols/awareness'

export interface TypingOptions {
  /** 每一段之間等多久（毫秒）；0 = 一次寫完。 */
  delayMs: number
  /** 整段最多花多久（毫秒）：文字很長時每段放大，不會打很久。 */
  maxMs?: number
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * y-codemirror.next 讀的游標格式：跟它自己送的一樣，直接放 RelativePosition 物件（序列化後空的欄位是 null）。
 * 不能用 relativePositionToJSON：它會省略空的欄位，y-codemirror 用 `!== null` 判斷，undefined 會被當成有值而解析失敗。
 */
export function setCursor(awareness: Awareness, text: Y.Text, anchor: number, head = anchor) {
  const rel = (i: number) => Y.createRelativePositionFromTypeIndex(text, i)
  awareness.setLocalStateField('cursor', { anchor: rel(anchor), head: rel(head) })
}

/** 相對位置現在對應到哪裡（別人同時在改，位置會移動）。 */
function resolve(text: Y.Text, pos: Y.RelativePosition): number {
  const doc = text.doc
  if (!doc) throw new Error('Y.Text 不在任何文件裡')
  return Y.createAbsolutePositionFromRelativePosition(pos, doc)?.index ?? text.length
}

/**
 * 在 index 插入 content，回傳插入後結尾的位置。
 * 插入點用相對位置追蹤：打字期間使用者在前面加了字，後面的段落還是會接在對的地方。
 */
export async function typeText(text: Y.Text, index: number, content: string, awareness: Awareness | null, opts: TypingOptions): Promise<number> {
  const chars = Array.from(content) // 用 code point 切，不會把 emoji 切成兩半
  const steps = opts.delayMs > 0 ? Math.max(1, Math.floor((opts.maxMs ?? 4000) / opts.delayMs)) : 1
  const size = Math.max(1, Math.ceil(chars.length / steps))
  let pos = Y.createRelativePositionFromTypeIndex(text, index)
  let end = index
  for (let i = 0; i < chars.length; i += size) {
    const chunk = chars.slice(i, i + size).join('')
    const at = resolve(text, pos)
    text.insert(at, chunk)
    end = at + chunk.length
    pos = Y.createRelativePositionFromTypeIndex(text, end)
    if (awareness) setCursor(awareness, text, end)
    if (opts.delayMs > 0 && i + size < chars.length) await sleep(opts.delayMs)
  }
  if (!chars.length && awareness) setCursor(awareness, text, index)
  return end
}

/** 刪掉 [from, to)，游標停在刪除的位置（先選起來一下，看得出刪了什麼）。 */
export async function deleteText(text: Y.Text, from: number, to: number, awareness: Awareness | null, opts: TypingOptions) {
  if (awareness && opts.delayMs > 0 && to > from) {
    setCursor(awareness, text, from, to)
    await sleep(Math.min(400, opts.delayMs * 20))
  }
  text.delete(from, to - from)
  if (awareness) setCursor(awareness, text, from)
}
