import { describe, expect, it } from 'vitest'
import { AI_QUICK_DEFAULT_SIZE, AI_QUICK_MIN_SIZE, clampAiQuickSize, parseAiQuickSize } from '../src/ai/quick-size'

describe('AI 懸浮視窗的大小', () => {
  it('不會比最小還小；不是數字就用預設', () => {
    expect(clampAiQuickSize({ width: 10, height: 10 })).toEqual(AI_QUICK_MIN_SIZE)
    expect(clampAiQuickSize({ width: 900.4, height: 700.6 })).toEqual({ width: 900, height: 701 })
    expect(clampAiQuickSize({ width: Number.NaN, height: Number.NaN })).toEqual(AI_QUICK_DEFAULT_SIZE)
  })

  it('最大只到視窗的 95% 寬、86% 高，但不會比最小還小', () => {
    expect(clampAiQuickSize({ width: 5000, height: 5000 }, { width: 1000, height: 1000 })).toEqual({ width: 950, height: 860 })
    expect(clampAiQuickSize({ width: 700, height: 500 }, { width: 1000, height: 1000 })).toEqual({ width: 700, height: 500 })
    expect(clampAiQuickSize({ width: 5000, height: 5000 }, { width: 300, height: 200 })).toEqual(AI_QUICK_MIN_SIZE)
  })

  it('讀存起來的大小；沒有或壞掉就用預設', () => {
    expect(parseAiQuickSize(null)).toEqual(AI_QUICK_DEFAULT_SIZE)
    expect(parseAiQuickSize('')).toEqual(AI_QUICK_DEFAULT_SIZE)
    expect(parseAiQuickSize('abc')).toEqual(AI_QUICK_DEFAULT_SIZE)
    expect(parseAiQuickSize('null')).toEqual(AI_QUICK_DEFAULT_SIZE)
    expect(parseAiQuickSize('{"width":1000,"height":700}')).toEqual({ width: 1000, height: 700 })
    expect(parseAiQuickSize('{"width":1000}')).toEqual({ width: 1000, height: AI_QUICK_DEFAULT_SIZE.height })
    expect(parseAiQuickSize('{"width":1,"height":1}')).toEqual(AI_QUICK_MIN_SIZE)
  })
})
