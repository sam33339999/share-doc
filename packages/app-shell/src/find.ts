// 「尋找與問答」頁：打的字留在這裡（換到別頁再回來還在）。問答的狀態在 ai/ask.ts。
import { create } from 'zustand'
import { useNav } from './stores'

/** 「尋找與問答」頁在網址裡的頁面 ID（不是檔案樹的節點；`:` 不會出現在節點 ID 裡）。 */
export const FIND_PAGE = ':find'

interface FindState {
  query: string
  /** 每要求一次加一：頁面看到變了就把焦點放回輸入框（已經開著時再按一次入口也要有反應）。 */
  focus: number
  setQuery: (query: string) => void
}

export const useFind = create<FindState>((set) => ({
  query: '',
  focus: 0,
  setQuery: (query) => set({ query }),
}))

/** 打開「尋找與問答」頁。有給 `query` 就帶過去（從尋找視窗轉過來）。 */
export function openFind(query?: string) {
  useFind.setState((s) => ({ focus: s.focus + 1, ...(query !== undefined ? { query } : {}) }))
  useNav.setState({ searchOpen: false, switcherOpen: false })
  useNav.getState().open(FIND_PAGE)
}
