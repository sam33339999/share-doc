import { describe, expect, it } from 'vitest'
import { clampSidebarWidth, parseSidebar, SIDEBAR_DEFAULT_WIDTH, SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH } from '../src/sidebar'

describe('側欄設定', () => {
  it('寬度限制在範圍內', () => {
    expect(clampSidebarWidth(50)).toBe(SIDEBAR_MIN_WIDTH)
    expect(clampSidebarWidth(9999)).toBe(SIDEBAR_MAX_WIDTH)
    expect(clampSidebarWidth(300.6)).toBe(301)
    expect(clampSidebarWidth(Number.NaN)).toBe(SIDEBAR_DEFAULT_WIDTH)
  })

  it('讀存起來的設定；沒有或壞掉就用預設', () => {
    expect(parseSidebar(null)).toEqual({ collapsed: false, width: SIDEBAR_DEFAULT_WIDTH })
    expect(parseSidebar('{bad')).toEqual({ collapsed: false, width: SIDEBAR_DEFAULT_WIDTH })
    expect(parseSidebar(JSON.stringify({ collapsed: true, width: 320 }))).toEqual({ collapsed: true, width: 320 })
    expect(parseSidebar(JSON.stringify({ collapsed: 'yes', width: '320' }))).toEqual({ collapsed: false, width: SIDEBAR_DEFAULT_WIDTH })
  })
})
