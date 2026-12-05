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
  /** 資料列是蓋在資料庫上的彈窗（在資料庫裡點開的），還是整頁（從連結、搜尋進來，或在彈窗按了展開）。不在網址裡，記在 history.state。 */
  rowPeek: boolean
  open: (id: string | null) => void
  /** 打開某個資料庫的一列，整頁顯示（連結、搜尋結果、通知…）。 */
  openRow: (db: string, row: string) => void
  /** 在目前的資料庫裡關掉資料列（null），或換成另一列（維持目前是彈窗還是整頁）。 */
  setRow: (row: string | null) => void
  /** 在目前的資料庫裡用彈窗點開一列。 */
  peekRow: (row: string) => void
  /** 彈窗裡的這一列展開成整頁。 */
  expandRow: () => void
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
  rowPeek: false,
  open: (current) => set((s) => (s.current === current ? {} : { current, row: null, rowPeek: false })),
  openRow: (db, row) => set({ current: db, row, rowPeek: false }),
  setRow: (row) => set((s) => ({ row, rowPeek: row ? s.rowPeek : false })),
  peekRow: (row) => set({ row, rowPeek: true }),
  expandRow: () => set({ rowPeek: false }),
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
