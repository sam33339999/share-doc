import { describe, expect, it } from 'vitest'
import { formatTime, FrameCache, frameAt } from '../src/timeline'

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
