import { create } from 'zustand'

/** 目前開啟的文件（節點 ID）與 UI 狀態。 */
interface NavState {
  current: string | null
  renaming: string | null
  expanded: Set<string>
  switcherOpen: boolean
  searchOpen: boolean
  /** 要打開的資料列（從搜尋結果跳過去）。 */
  pendingRow: { db: string; row: string } | null
  open: (id: string | null) => void
  openRow: (db: string, row: string) => void
  setSearchOpen: (open: boolean) => void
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
  pendingRow: null,
  open: (current) => set({ current }),
  openRow: (db, row) => set({ current: db, pendingRow: { db, row } }),
  setSearchOpen: (searchOpen) => set({ searchOpen }),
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
