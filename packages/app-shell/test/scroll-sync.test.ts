import { describe, expect, it } from 'vitest'
import { lineToOffset, offsetToLine } from '../src/scroll-sync'

const anchors = [
  { line: 0, top: 0 },
  { line: 10, top: 200 },
  { line: 20, top: 600 },
]

describe('捲動同步的位置換算', () => {
  it('行號 → 預覽位置（區間內線性內插）', () => {
    expect(lineToOffset(anchors, 0, 1000)).toBe(0)
    expect(lineToOffset(anchors, 5, 1000)).toBe(100)
    expect(lineToOffset(anchors, 15, 1000)).toBe(400)
    expect(lineToOffset(anchors, 99, 1000)).toBe(600)
    expect(lineToOffset(anchors, 99, 300)).toBe(300)
    expect(lineToOffset([], 5, 1000)).toBe(0)
  })
  it('預覽位置 → 行號（反向）', () => {
    expect(offsetToLine(anchors, 100)).toBe(5)
    expect(offsetToLine(anchors, 400)).toBe(15)
    expect(offsetToLine(anchors, 5000)).toBe(20)
    for (const line of [0, 3, 10, 17.5]) expect(offsetToLine(anchors, lineToOffset(anchors, line, 1000))).toBeCloseTo(line)
  })
})
