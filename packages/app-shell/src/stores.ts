import { create } from 'zustand'

/** 目前開啟的文件（節點 ID）與 UI 狀態。 */
interface NavState {
  current: string | null
  renaming: string | null
  expanded: Set<string>
  switcherOpen: boolean
  searchOpen: boolean
  /** 打開全文搜尋時預先填入的關鍵字（從快速切換跳過去）。 */
  searchSeed: string | null
  /** 打開快速切換時預先填入的標題（從指令面板跳過去）。 */
  switcherSeed: string | null
  /** 目前的資料庫裡點開的資料列（網址的最後一段）。 */
  row: string | null
  open: (id: string | null) => void
  openRow: (db: string, row: string) => void
  /** 在目前的資料庫裡點開、關掉資料列。 */
  setRow: (row: string | null) => void
  setSearchOpen: (open: boolean) => void
  openSearch: (query: string) => void
  setRenaming: (id: string | null) => void
  toggle: (id: string, open?: boolean) => void
  setSwitcherOpen: (open: boolean) => void
}

export const useNav = create<NavState>((set) => ({
  current: null,
  renaming: null,
  expanded: new Set(),
  switcherOpen: false,
  searchOpen: false,
  searchSeed: null,
  switcherSeed: null,
  row: null,
  open: (current) => set((s) => (s.current === current ? {} : { current, row: null })),
  openRow: (db, row) => set({ current: db, row }),
  setRow: (row) => set({ row }),
  setSearchOpen: (searchOpen) => set({ searchOpen }),
  openSearch: (query) => set({ searchOpen: true, searchSeed: query, switcherOpen: false }),
  setRenaming: (renaming) => set({ renaming }),
  toggle: (id, open) =>
    set((s) => {
      const expanded = new Set(s.expanded)
      const want = open ?? !expanded.has(id)
      if (want) expanded.add(id)
      else expanded.delete(id)
      return { expanded }
    }),
  setSwitcherOpen: (switcherOpen) => set({ switcherOpen }),
}))
