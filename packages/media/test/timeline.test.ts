import { describe, expect, it } from 'vitest'
import { formatTime, FrameCache, frameAt, seekIndex, segmentAt } from '../src/timeline'

describe('時間軸', () => {
  const starts = [0, 50, 150, 350]
  it('時間對應到格數', () => {
    expect(frameAt(starts, -5)).toBe(0)
    expect(frameAt(starts, 0)).toBe(0)
    expect(frameAt(starts, 49)).toBe(0)
    expect(frameAt(starts, 50)).toBe(1)
    expect(frameAt(starts, 349)).toBe(2)
    expect(frameAt(starts, 10_000)).toBe(3)
    expect(frameAt([], 10)).toBe(0)
  })
  it('時間顯示', () => {
    expect(formatTime(1234)).toBe('1.23s')
    expect(formatTime(75_500)).toBe('1:15.5')
  })
  it('LRU 快取', () => {
    const c = new FrameCache<string>(2)
    c.set(1, 'a')
    c.set(2, 'b')
    c.get(1)
    c.set(3, 'c')
    expect(c.get(2)).toBeUndefined()
    expect(c.get(1)).toBe('a')
    expect(c.size).toBe(2)
  })
})

describe('段落和跳轉', () => {
  const info = { frameCount: 5, starts: [0, 100, 200, 300, 400], duration: 500, segments: [0, 3] }
  it('segmentAt', () => {
    expect([0, 1, 2, 3, 4].map((i) => segmentAt(info.segments, i))).toEqual([0, 0, 0, 1, 1])
  })
  it('seekIndex：秒、格（從 1 開始）、段（從 1 開始），超出範圍夾住', () => {
    expect(seekIndex(info, { t: 0.25 })).toBe(2)
    expect(seekIndex(info, { t: 99 })).toBe(4)
    expect(seekIndex(info, { frame: 1 })).toBe(0)
    expect(seekIndex(info, { frame: 99 })).toBe(4)
    expect(seekIndex(info, { seg: 2 })).toBe(3)
    expect(seekIndex(info, { seg: 9 })).toBe(3)
    expect(seekIndex({ ...info, segments: [] }, { seg: 2 })).toBe(0)
    expect(seekIndex(info, {})).toBeNull()
  })
})
