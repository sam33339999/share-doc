// 上一頁／下一頁。
//
// 換頁本來就寫進瀏覽器的瀏覽紀錄（App 的 writeUrl），所以「回到剛才那頁」就是 history.back()。
// 瀏覽器不會說前面、後面還有沒有紀錄，所以每一筆在 history.state 裡編號（i）：
// 目前在第幾筆（index）、走到過最後面的是第幾筆（top），按鈕和指令靠這兩個數字決定能不能按。
import { create } from 'zustand'

/** 每一筆瀏覽紀錄記的東西：編號，和資料列是不是彈窗（App 的 historyPeek）。 */
export interface HistoryEntry {
  i?: number
  peek?: boolean
}

/** 用到的 window.history（測試換成假的）。 */
export interface HistoryLike {
  readonly state: unknown
  pushState(state: unknown, unused: string, url?: string): void
  replaceState(state: unknown, unused: string, url?: string): void
  back(): void
  forward(): void
}

interface NavHistoryState {
  index: number
  top: number
}

export const useNavHistory = create<NavHistoryState>(() => ({ index: 0, top: 0 }))

/** 重新整理後 history.state 還在，但「後面還有幾筆」要自己記（同一個分頁有效）。 */
const TOP_KEY = 'sd:nav-top'

const entryIndex = (h: HistoryLike): number | null => {
  const i = (h.state as HistoryEntry | null)?.i
  return typeof i === 'number' ? i : null
}

function set(index: number, top: number) {
  useNavHistory.setState({ index, top })
  try {
    sessionStorage.setItem(TOP_KEY, String(top))
  } catch {
    // 沒有 sessionStorage（測試、隱私模式）：重新整理後「下一頁」不能按而已
  }
}

/** 開啟時：重新整理、從別的網站按上一頁回來的，接著原本的編號。 */
export function initNavHistory(h: HistoryLike = history) {
  const i = entryIndex(h)
  if (i === null) return set(0, 0)
  let saved = 0
  try {
    saved = Number(sessionStorage.getItem(TOP_KEY)) || 0
  } catch {
    // 同上
  }
  set(i, Math.max(i, saved))
}

/** 寫一筆瀏覽紀錄：push 是新的一筆（後面的「下一頁」就沒了），不然取代現在這筆。 */
export function writeHistory(push: boolean, peek: boolean, url: string, h: HistoryLike = history) {
  const { index, top } = useNavHistory.getState()
  const i = push ? index + 1 : index
  const state: HistoryEntry = peek ? { i, peek: true } : { i }
  if (push) h.pushState(state, '', url)
  else h.replaceState(state, '', url)
  set(i, push ? i : top)
}

/**
 * 瀏覽紀錄換了一筆（上一頁、下一頁、手動改網址、外部連結）之後：看現在在第幾筆。
 * 沒編號的是剛產生的新一筆（改網址、location.hash = …），排在剛才那筆後面。
 */
export function syncNavHistory(h: HistoryLike = history) {
  const { index, top } = useNavHistory.getState()
  const i = entryIndex(h)
  if (i !== null) {
    if (i !== index || i > top) set(i, Math.max(top, i))
    return
  }
  const next = index + 1
  h.replaceState({ ...(h.state as HistoryEntry | null), i: next }, '')
  set(next, next)
}

export const canGoBack = (s: NavHistoryState) => s.index > 0
export const canGoForward = (s: NavHistoryState) => s.index < s.top

export function goBack(h: HistoryLike = history) {
  if (canGoBack(useNavHistory.getState())) h.back()
}

export function goForward(h: HistoryLike = history) {
  if (canGoForward(useNavHistory.getState())) h.forward()
}
