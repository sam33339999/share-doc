// 版面容器：`:::center` / `:::left` / `:::right` 對齊，`:::row [比例…]` 並排（欄之間用 `|||` 分隔），
// `:::block` 把多個段落、圖包成一組（並排時整組算一欄），`:::` 結束。
// 存的是純 Markdown；在 GitHub 上會照字面顯示，內容不會遺失。
//
// 規則：
// - 標記必須單獨一行、從行首開始
// - 程式碼區塊（``` 或 ~~~）裡的標記不算
// - 可以巢狀（例如 row 的某一欄裡放 :::center）
// - 沒有結尾 `:::` 的容器當成一般文字（打字打到一半時不會讓版面亂掉）

export const ALIGNS = ['left', 'center', 'right'] as const
export type Align = (typeof ALIGNS)[number]

/** 所有 `:::` 容器種類（解析和型別都從這裡來；`/` 選單要每一種都有，見 slash-commands 的測試）。 */
export const CONTAINER_KINDS = [...ALIGNS, 'row', 'block'] as const
export type ContainerKind = (typeof CONTAINER_KINDS)[number]

/** `line`：這個節點在原文的起始行（從 0 開始），給分割模式的捲動同步用。 */
export type LayoutNode =
  | { type: 'md'; text: string; line?: number }
  | { type: 'align'; align: Align; children: LayoutNode[]; line?: number }
  | { type: 'block'; children: LayoutNode[]; line?: number }
  | { type: 'row'; ratios: number[]; columns: LayoutNode[][]; line?: number }

const OPEN = new RegExp(`^:::[ \\t]*(${CONTAINER_KINDS.join('|')})((?:[ \\t]+\\d+(?:\\.\\d+)?)*)[ \\t]*$`)
const CLOSE = /^:::[ \t]*$/
const SEP = /^\|\|\|[ \t]*$/
const FENCE = /^(`{3,}|~{3,})/

/**
 * 並排的欄寬寫成文字：比例約成最簡單的整數（[50, 50] → `:::row`、[30, 60] → `:::row 1 2`）。
 * 每一欄至少 1。
 */
export function rowOpener(ratios: number[]): string {
  const sum = ratios.reduce((a, b) => a + b, 0) || 1
  const frac = ratios.map((r) => r / sum)
  const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a)
  // 先找誤差在 1% 以內、最小的整數比（拖到 33% / 67% 寫成 1 2）；找不到就用百分比
  let ints: number[] | null = null
  for (let scale = 1; scale <= 20 && !ints; scale++) {
    const cand = frac.map((f) => Math.max(1, Math.round(f * scale)))
    const total = cand.reduce((a, b) => a + b, 0)
    if (cand.every((n, i) => Math.abs(n / total - frac[i]!) <= 0.01)) ints = cand
  }
  ints ??= frac.map((f) => Math.max(1, Math.round(f * 100)))
  const g = ints.reduce(gcd)
  const simple = ints.map((n) => n / g)
  return simple.every((n) => n === simple[0]) ? ':::row' : `:::row ${simple.join(' ')}`
}

/** 純文字版的「設定欄寬」（預覽模式用，沒有 EditorView）：第 `line` 行（從 0 開始）是 `:::row` 時回傳要做的取代。 */
export function rowRatiosEdit(text: string, line: number, ratios: number[]): { from: number; to: number; insert: string } | null {
  const lines = text.split('\n')
  const opener = lines[line]
  if (opener === undefined || parseOpener(opener)?.kind !== 'row') return null
  let from = 0
  for (let i = 0; i < line; i++) from += lines[i]!.length + 1
  return { from, to: from + opener.length, insert: rowOpener(ratios) }
}

export function parseOpener(line: string): { kind: ContainerKind; ratios: number[] } | null {
  const m = OPEN.exec(line)
  if (!m) return null
  const ratios = (m[2] ?? '').trim().split(/\s+/).filter(Boolean).map(Number).filter((n) => n > 0)
  return { kind: m[1] as ContainerKind, ratios }
}

/** 一個最上層容器在文件裡的位置（給混合模式用）。 */
export interface LayoutRange {
  from: number
  /** 結尾 `:::` 那一行的行尾。 */
  to: number
  kind: ContainerKind
  /** 容器的完整原始碼（含開頭、結尾標記）。 */
  source: string
}

interface Line {
  text: string
  from: number
  to: number
}

function lines(text: string): Line[] {
  const out: Line[] = []
  let pos = 0
  for (const t of text.split('\n')) {
    out.push({ text: t, from: pos, to: pos + t.length })
    pos += t.length + 1
  }
  return out
}

/** 找出所有「有結尾」的最上層容器。 */
export function scanLayout(text: string): LayoutRange[] {
  const out: LayoutRange[] = []
  const stack: { kind: ContainerKind; from: number }[] = []
  let fence: string | null = null
  for (const l of lines(text)) {
    const f = FENCE.exec(l.text)
    if (fence) {
      if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length && l.text.trim() === f[1]) fence = null
      continue
    }
    if (f) {
      fence = f[1]!
      continue
    }
    const open = parseOpener(l.text)
    if (open) {
      stack.push({ kind: open.kind, from: l.from })
    } else if (CLOSE.test(l.text) && stack.length) {
      const top = stack.pop()!
      if (stack.length === 0) out.push({ from: top.from, to: l.to, kind: top.kind, source: text.slice(top.from, l.to) })
    }
  }
  return out
}

/** 把文字解析成版面樹（給預覽模式和混合模式的容器 widget 用）。 */
export function parseLayoutTree(text: string): LayoutNode[] {
  type Base = { nodes: LayoutNode[]; buf: string[]; bufLine: number; line: number }
  type Frame =
    | ({ type: 'root' } & Base)
    | ({ type: 'align'; align: Align; opener: string } & Base)
    | ({ type: 'block'; opener: string } & Base)
    | ({ type: 'row'; ratios: number[]; columns: LayoutNode[][]; opener: string } & Base)
  let lineNo = -1
  const push = (f: Frame, l: string) => {
    if (!f.buf.length) f.bufLine = lineNo
    f.buf.push(l)
  }
  const flush = (f: Frame) => {
    if (f.buf.length) {
      f.nodes.push({ type: 'md', text: f.buf.join('\n'), line: f.bufLine })
      f.buf = []
    }
  }
  const root: Frame = { type: 'root', nodes: [], buf: [], bufLine: 0, line: 0 }
  const stack: Frame[] = [root]
  let fence: string | null = null
  const top = () => stack[stack.length - 1]!

  for (const line of text.split('\n')) {
    lineNo++
    const f = FENCE.exec(line)
    if (fence) {
      push(top(), line)
      if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length && line.trim() === f[1]) fence = null
      continue
    }
    if (f) {
      fence = f[1]!
      push(top(), line)
      continue
    }
    const open = parseOpener(line)
    if (open) {
      flush(top())
      const base = { nodes: [], buf: [], bufLine: lineNo, line: lineNo, opener: line }
      stack.push(
        open.kind === 'row'
          ? { type: 'row', ratios: open.ratios, columns: [], ...base }
          : open.kind === 'block'
            ? { type: 'block', ...base }
            : { type: 'align', align: open.kind, ...base },
      )
      continue
    }
    const cur = top()
    if (SEP.test(line) && cur.type === 'row') {
      flush(cur)
      cur.columns.push(cur.nodes)
      cur.nodes = []
      continue
    }
    if (CLOSE.test(line) && cur.type !== 'root') {
      flush(cur)
      stack.pop()
      const node: LayoutNode =
        cur.type === 'align'
          ? { type: 'align', align: cur.align, children: cur.nodes, line: cur.line }
          : cur.type === 'block'
            ? { type: 'block', children: cur.nodes, line: cur.line }
            : { type: 'row', ratios: cur.ratios, columns: [...cur.columns, cur.nodes], line: cur.line }
      flush(top())
      top().nodes.push(node)
      continue
    }
    push(cur, line)
  }
  // 沒有結尾的容器：退回成一般文字
  while (stack.length > 1) {
    const f = stack.pop()!
    flush(f)
    const parent = top()
    flush(parent)
    const raw = (f.type === 'row' ? [...f.columns.map((c) => serialize(c)), serialize(f.nodes)].join('\n|||\n') : serialize(f.nodes))
    const opener = f.type === 'root' ? '' : f.opener
    if (!parent.buf.length) parent.bufLine = f.line
    parent.buf.push(raw ? `${opener}\n${raw}` : opener)
  }
  flush(root)
  return root.nodes
}

/** 版面樹轉回 Markdown（parseLayoutTree 的反向，用在退回一般文字時）。 */
export function serialize(nodes: LayoutNode[]): string {
  return nodes
    .map((n) => {
      if (n.type === 'md') return n.text
      if (n.type === 'align') return `:::${n.align}\n${serialize(n.children)}\n:::`
      if (n.type === 'block') return `:::block\n${serialize(n.children)}\n:::`
      const head = n.ratios.length ? `:::row ${n.ratios.join(' ')}` : ':::row'
      return `${head}\n${n.columns.map(serialize).join('\n|||\n')}\n:::`
    })
    .join('\n')
}
