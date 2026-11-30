import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { dayKey, monthGrid, shiftMonth, todayKey } from '../src/calendar'
import { addProp, addView, deleteProp, initDatabase, readViews } from '../src/database'

describe('日曆的日期計算', () => {
  it('dayKey：只接受存在的日期，可以帶時間', () => {
    expect(dayKey('2026-11-30')).toBe('2026-11-30')
    expect(dayKey('2026-11-30T09:00')).toBe('2026-11-30')
    expect(dayKey('2026-02-31')).toBeNull()
    expect(dayKey('2028-02-29')).toBe('2028-02-29')
    expect(dayKey('11/30')).toBeNull()
    expect(dayKey(20261130)).toBeNull()
    expect(dayKey(null)).toBeNull()
  })

  it('monthGrid：6 週 × 7 天，從包含 1 號的那一週開始', () => {
    // 2026-11-01 是星期日
    const sun = monthGrid(2026, 11, 0)
    expect(sun).toHaveLength(42)
    expect(sun[0]).toBe('2026-11-01')
    expect(sun[29]).toBe('2026-11-30')
    expect(sun.at(-1)).toBe('2026-12-12')
    // 星期一開始：前面補 10/26–10/31
    const mon = monthGrid(2026, 11, 1)
    expect(mon[0]).toBe('2026-10-26')
    expect(mon[6]).toBe('2026-11-01')
    // 跨年
    expect(monthGrid(2027, 1, 0)[0]).toBe('2026-12-27')
  })

  it('shiftMonth 跨年', () => {
    expect(shiftMonth(2026, 12, 1)).toEqual({ year: 2027, month: 1 })
    expect(shiftMonth(2026, 1, -1)).toEqual({ year: 2025, month: 12 })
    expect(shiftMonth(2026, 11, -23)).toEqual({ year: 2024, month: 12 })
  })

  it('todayKey 用本地時間', () => {
    expect(todayKey(new Date(2026, 10, 30, 23, 59))).toBe('2026-11-30')
  })
})

describe('日曆檢視', () => {
  it('記住日期欄位；刪掉欄位時一起清掉', () => {
    const doc = new Y.Doc()
    initDatabase(doc, { title: '名稱', view: '表格' })
    const due = addProp(doc, { name: '到期', type: 'date' })
    const id = addView(doc, 'calendar', '日曆', null, due)
    expect(readViews(doc).find((v) => v.id === id)).toMatchObject({ type: 'calendar', dateProp: due, groupBy: null })
    deleteProp(doc, due)
    expect(readViews(doc).find((v) => v.id === id)?.dateProp).toBeNull()
  })
})
