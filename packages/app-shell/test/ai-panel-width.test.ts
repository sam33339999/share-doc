import { describe, expect, it } from 'vitest'
import { AI_PANEL_DEFAULT_WIDTH, AI_PANEL_MAX_WIDTH, AI_PANEL_MIN_WIDTH, clampAiPanelWidth, parseAiPanelWidth } from '../src/ai/panel-width'

describe('AI 面板寬度', () => {
  it('寬度限制在範圍內', () => {
    expect(clampAiPanelWidth(50)).toBe(AI_PANEL_MIN_WIDTH)
    expect(clampAiPanelWidth(9999)).toBe(AI_PANEL_MAX_WIDTH)
    expect(clampAiPanelWidth(420.6)).toBe(421)
    expect(clampAiPanelWidth(Number.NaN)).toBe(AI_PANEL_DEFAULT_WIDTH)
  })

  it('最寬只到視窗的六成，但不會比最窄還窄', () => {
    expect(clampAiPanelWidth(900, 1000)).toBe(600)
    expect(clampAiPanelWidth(500, 1000)).toBe(500)
    expect(clampAiPanelWidth(900, 400)).toBe(AI_PANEL_MIN_WIDTH)
  })

  it('讀存起來的寬度；沒有或壞掉就用預設', () => {
    expect(parseAiPanelWidth(null)).toBe(AI_PANEL_DEFAULT_WIDTH)
    expect(parseAiPanelWidth('')).toBe(AI_PANEL_DEFAULT_WIDTH)
    expect(parseAiPanelWidth('abc')).toBe(AI_PANEL_DEFAULT_WIDTH)
    expect(parseAiPanelWidth('520')).toBe(520)
    expect(parseAiPanelWidth('10')).toBe(AI_PANEL_MIN_WIDTH)
  })
})
