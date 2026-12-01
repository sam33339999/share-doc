// 以「行」為單位的文字差異（Myers），給版本歷史用：顯示兩個版本差在哪裡，還原時只改有差的行。
import type * as Y from 'yjs'

export type DiffLine = { type: 'same' | 'add' | 'del'; text: string }

/** 中間不同的部分超過這麼多「編輯步數」就不再找最短的差異，直接當成整段換掉（避免很大的文件算太久）。 */
const MAX_EDITS = 4000

/** 切成行，每一行帶著自己結尾的換行（最後一行可能沒有），接回去就是原文。 */
function splitLines(s: string): string[] {
  return s.match(/[^\n]*\n|[^\n]+/g) ?? []
}

/** Myers 演算法：a → b 的最短編輯（只處理去掉頭尾相同之後的中間部分）。 */
function myers(a: string[], b: string[]): DiffLine[] | null {
  const n = a.length
  const m = b.length
  const max = n + m
  const offset = max + 1
  const v = new Int32Array(2 * max + 3)
  const trace: Int32Array[] = []
  for (let d = 0; d <= max; d++) {
    if (d > MAX_EDITS) return null
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[offset + k] = x
      if (x >= n && y >= m) return backtrack(trace, a, b, offset, d)
    }
  }
  return null
}

function backtrack(trace: Int32Array[], a: string[], b: string[], offset: number, dEnd: number): DiffLine[] {
  const out: DiffLine[] = []
  let x = a.length
  let y = b.length
  for (let d = dEnd; d > 0; d--) {
    const v = trace[d]!
    const k = x - y
    const prevK = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? k + 1 : k - 1
    const prevX = v[offset + prevK]!
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      out.push({ type: 'same', text: a[--x]! })
      y--
    }
    if (x === prevX) out.push({ type: 'add', text: b[--y]! })
    else out.push({ type: 'del', text: a[--x]! })
  }
  while (x > 0 && y > 0) {
    out.push({ type: 'same', text: a[--x]! })
    y--
  }
  return out.reverse()
}

/** 以行（帶換行）為單位的差異。 */
function diffTokens(a: string[], b: string[]): DiffLine[] {
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const midA = a.slice(head, a.length - tail)
  const midB = b.slice(head, b.length - tail)
  const mid = myers(midA, midB) ?? [
    ...midA.map((text) => ({ type: 'del' as const, text })),
    ...midB.map((text) => ({ type: 'add' as const, text })),
  ]
  return [
    ...a.slice(0, head).map((text) => ({ type: 'same' as const, text })),
    ...mid,
    ...a.slice(a.length - tail).map((text) => ({ type: 'same' as const, text })),
  ]
}

/** `before` → `after` 每一行是相同、新增還是刪除（`text` 不含換行）。 */
export function diffLines(before: string, after: string): DiffLine[] {
  // 顯示用：不帶換行比較（最後一行有沒有換行不會讓那一行變成「改過」）
  const lines = (t: string) => (t === '' ? [] : t.split('\n'))
  return diffTokens(lines(before), lines(after))
}

/** 新增、刪除了幾行。 */
export function diffStats(lines: DiffLine[]): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const l of lines) {
    if (l.type === 'add') added++
    else if (l.type === 'del') removed++
  }
  return { added, removed }
}

export interface TextEdit {
  from: number
  to: number
  insert: string
}

/**
 * 把 `before` 改成 `after` 要做的修改（位置是 `before` 裡的 UTF-16 offset，從前面往後排）。
 * 只改有差的行，沒改到的地方別人的游標、同時在打的字都不受影響。
 */
export function textEdits(before: string, after: string): TextEdit[] {
  if (before === after) return []
  const lines = diffTokens(splitLines(before), splitLines(after))
  const edits: TextEdit[] = []
  let pos = 0 // 在 before 裡的位置
  let k = 0
  while (k < lines.length) {
    if (lines[k]!.type === 'same') {
      pos += lines[k]!.text.length
      k++
      continue
    }
    // 一段連續的刪除和新增換成一次修改
    const from = pos
    let insert = ''
    while (k < lines.length && lines[k]!.type !== 'same') {
      if (lines[k]!.type === 'del') pos += lines[k]!.text.length
      else insert += lines[k]!.text
      k++
    }
    edits.push({ from, to: pos, insert })
  }
  return edits
}

/** 把 Y.Text 改成 `target`（一個 transaction，只動有差的行）。 */
export function setTextTo(text: Y.Text, target: string, origin?: unknown) {
  const edits = textEdits(text.toString(), target)
  if (!edits.length) return
  const run = () => {
    // 從後面往前改，前面的位置才不會跑掉
    for (const e of [...edits].reverse()) {
      if (e.to > e.from) text.delete(e.from, e.to - e.from)
      if (e.insert) text.insert(e.from, e.insert)
    }
  }
  if (text.doc) text.doc.transact(run, origin)
  else run()
}

/** 把 textEdits 套用到字串上（測試和預覽用）。 */
export function applyTextEdits(s: string, edits: TextEdit[]): string {
  let out = s
  for (const e of [...edits].reverse()) out = out.slice(0, e.from) + e.insert + out.slice(e.to)
  return out
}
