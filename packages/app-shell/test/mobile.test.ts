import { TOUCH_ACTIONS } from '@share-doc/editor'
import { LANGUAGES, resources } from '@share-doc/i18n'
import { describe, expect, it } from 'vitest'
import { isCloseSwipe, isMobileLayout, isMobileWidth, KEYBOARD_MIN_HEIGHT, keyboardInset, MOBILE_MAX_WIDTH, MOBILE_QUERY } from '../src/mobile'

describe('手機版面', () => {
  it('只看寬度：767px 以下是手機版面（跟 Tailwind 的 md 斷點、mobile.css 同一個數字）', () => {
    expect(MOBILE_MAX_WIDTH).toBe(767)
    expect(MOBILE_QUERY).toBe('(max-width: 767px)')
    expect(isMobileWidth(390)).toBe(true)
    expect(isMobileWidth(767)).toBe(true)
    expect(isMobileWidth(768)).toBe(false)
    expect(isMobileWidth(1280)).toBe(false)
  })

  it('沒有 matchMedia 的環境（測試、伺服器）當成桌面版面', () => {
    expect(isMobileLayout()).toBe(false)
  })

  it('鍵盤蓋住的高度：版面高度 − 可視高度 − 可視區域的位移', () => {
    // iOS：版面 844，鍵盤打開後可視高度剩 508
    expect(keyboardInset(844, 508, 0)).toBe(336)
    // 整頁被往上推了 100：鍵盤蓋住的是剩下的部分
    expect(keyboardInset(844, 508, 100)).toBe(236)
    // Android（版面跟著縮）：沒有被蓋住
    expect(keyboardInset(520, 520, 0)).toBe(0)
  })

  it('網址列收合那種小變化不算鍵盤', () => {
    expect(keyboardInset(844, 844 - (KEYBOARD_MIN_HEIGHT - 1), 0)).toBe(0)
    expect(keyboardInset(844, 844 - KEYBOARD_MIN_HEIGHT, 0)).toBe(KEYBOARD_MIN_HEIGHT)
    expect(keyboardInset(700, 760, 0)).toBe(0)
  })

  it('抽屜往左滑才關：要夠遠、主要是橫的', () => {
    expect(isCloseSwipe(-80, 5)).toBe(true)
    expect(isCloseSwipe(-40, 0)).toBe(false) // 不夠遠
    expect(isCloseSwipe(80, 0)).toBe(false) // 往右
    expect(isCloseSwipe(-80, 70)).toBe(false) // 斜的（在捲檔案樹）
  })
})

// 鍵盤上方那排按鈕的名稱：每個動作在每種語言都要有（漏了會直接顯示 key）。editor 不依賴 i18n，只有這裡兩邊都看得到。
describe.each(LANGUAGES)('編輯按鈕列的名稱（%s）', (lng) => {
  const mobile = resources[lng].translation.mobile as { actions: Record<string, unknown> } & Record<string, unknown>

  it.each([...TOUCH_ACTIONS])('動作 %s 有名稱', (action) => {
    expect(mobile.actions[action]).toEqual(expect.stringMatching(/\S/))
  })

  it('沒有已經刪掉的動作還留著名稱', () => {
    expect(Object.keys(mobile.actions).sort()).toEqual([...TOUCH_ACTIONS].sort())
  })

  it.each(['menu', 'editBar', 'hideKeyboard', 'bold'])('%s 有名稱', (key) => {
    expect(mobile[key]).toEqual(expect.stringMatching(/\S/))
  })
})
