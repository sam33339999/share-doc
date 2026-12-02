// 分割模式的捲動同步：用預覽裡每個區塊的 data-line（原文行號）對應位置。

export interface Anchor {
  line: number
  top: number
}

/** 預覽裡的錨點（依行號排序，位置必須遞增；並排的欄位等不遞增的錨點會被略過）。 */
export function previewAnchors(container: HTMLElement): Anchor[] {
  const base = container.getBoundingClientRect().top - container.scrollTop
  // 嵌入的筆記裡的 data-line 是另一篇的行號，不算
  const all = [...container.querySelectorAll<HTMLElement>('[data-line]')]
    .filter((el) => !el.parentElement?.closest('.sd-embed-content'))
    .map((el) => ({ line: Number(el.dataset.line), top: el.getBoundingClientRect().top - base }))
    .filter((a) => Number.isFinite(a.line))
    .sort((a, b) => a.line - b.line || a.top - b.top)
  const out: Anchor[] = []
  for (const a of all) {
    const last = out[out.length - 1]
    if (!last || (a.line > last.line && a.top > last.top)) out.push(a)
  }
  return out
}

/** 原文的（小數）行號 → 預覽的捲動位置。 */
export function lineToOffset(anchors: Anchor[], line: number, maxScroll: number): number {
  if (!anchors.length) return 0
  if (line <= anchors[0]!.line) return Math.max(0, anchors[0]!.top * (line / Math.max(anchors[0]!.line, 1)))
  for (let i = 0; i < anchors.length - 1; i++) {
    const a = anchors[i]!
    const b = anchors[i + 1]!
    if (line >= a.line && line < b.line) return a.top + ((line - a.line) / (b.line - a.line)) * (b.top - a.top)
  }
  const last = anchors[anchors.length - 1]!
  return Math.min(maxScroll, last.top)
}

/** 預覽的捲動位置 → 原文的（小數）行號。 */
export function offsetToLine(anchors: Anchor[], offset: number): number {
  if (!anchors.length) return 0
  if (offset <= anchors[0]!.top) return anchors[0]!.top > 0 ? (offset / anchors[0]!.top) * anchors[0]!.line : anchors[0]!.line
  for (let i = 0; i < anchors.length - 1; i++) {
    const a = anchors[i]!
    const b = anchors[i + 1]!
    if (offset >= a.top && offset < b.top) return a.line + ((offset - a.top) / (b.top - a.top)) * (b.line - a.line)
  }
  return anchors[anchors.length - 1]!.line
}
