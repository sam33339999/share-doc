// 手機版面（窄螢幕）：側欄變成抽屜、頁面一次只顯示一欄、面板蓋滿畫面、鍵盤上方有一排編輯按鈕。
//
// 判斷只看視窗寬度，不看是哪個平台：手機瀏覽器、之後的手機 App、把桌面版視窗拉得很窄，都是同一套版面。
import { useEffect, useSyncExternalStore } from 'react'
import { create } from 'zustand'

/** 比這個寬度窄就用手機版面（跟 Tailwind 的 `md` 斷點同一個數字，CSS 裡可以用 `max-md:`）。 */
export const MOBILE_MAX_WIDTH = 767
export const MOBILE_QUERY = `(max-width: ${MOBILE_MAX_WIDTH}px)`

export const isMobileWidth = (width: number) => width <= MOBILE_MAX_WIDTH

const media = () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(MOBILE_QUERY) : null)

/** 現在是不是手機版面（不在元件裡用）。 */
export const isMobileLayout = () => media()?.matches ?? false

function subscribe(onChange: () => void) {
  const m = media()
  if (!m) return () => {}
  m.addEventListener('change', onChange)
  return () => m.removeEventListener('change', onChange)
}

/** 現在是不是手機版面；視窗寬度跨過斷點時重新 render。 */
export function useIsMobile(): boolean {
  return useSyncExternalStore(subscribe, isMobileLayout, () => false)
}

interface MobileNavState {
  /** 手機版面的側欄抽屜是不是打開的（不存起來：每次打開 App 都先看到上次的頁面）。 */
  drawerOpen: boolean
  setDrawerOpen: (open: boolean) => void
}

export const useMobileNav = create<MobileNavState>((set) => ({
  drawerOpen: false,
  setDrawerOpen: (drawerOpen) => set({ drawerOpen }),
}))

/** 在抽屜上的這一下滑動算不算「往左滑關掉」：往左超過 60px，而且主要是橫的（不是在捲檔案樹）。 */
export const isCloseSwipe = (dx: number, dy: number) => dx <= -60 && Math.abs(dx) > Math.abs(dy) * 1.5

/** 螢幕鍵盤大概佔了多高才算「鍵盤打開了」（瀏覽器的網址列收合也會讓可視高度變一點）。 */
export const KEYBOARD_MIN_HEIGHT = 120

/** 螢幕鍵盤蓋住了多少：版面高度 − 可視高度 − 可視區域往下捲了多少（iOS 鍵盤打開時版面不會縮，只有可視區域變小）。 */
export function keyboardInset(layoutHeight: number, visualHeight: number, offsetTop: number): number {
  const inset = Math.round(layoutHeight - visualHeight - offsetTop)
  return inset >= KEYBOARD_MIN_HEIGHT ? inset : 0
}

/**
 * 把可視區域的高度寫進 CSS 變數，讓版面只佔鍵盤上方看得到的部分：
 * `--sd-vh`（可視高度）、`--sd-kb`（鍵盤蓋住的高度）；`data-keyboard` 標在 <html> 上表示鍵盤開著。
 * 只在手機版面作用，離開時清掉。
 */
export function useVisualViewport(enabled: boolean) {
  useEffect(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null
    if (!enabled || !vv) return
    const root = document.documentElement
    const update = () => {
      const kb = keyboardInset(window.innerHeight, vv.height, vv.offsetTop)
      root.style.setProperty('--sd-vh', `${Math.round(vv.height)}px`)
      root.style.setProperty('--sd-kb', `${kb}px`)
      if (kb) root.dataset.keyboard = 'true'
      else delete root.dataset.keyboard
      // iOS：鍵盤打開時整頁會被往上推，版面已經縮到可視高度了，推回去
      if (vv.offsetTop > 0 && window.scrollY > 0) window.scrollTo(0, 0)
    }
    update()
    vv.addEventListener('resize', update)
    vv.addEventListener('scroll', update)
    return () => {
      vv.removeEventListener('resize', update)
      vv.removeEventListener('scroll', update)
      root.style.removeProperty('--sd-vh')
      root.style.removeProperty('--sd-kb')
      delete root.dataset.keyboard
    }
  }, [enabled])
}
