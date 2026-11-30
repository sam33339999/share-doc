import { create } from 'zustand'

/** 目前開啟的文件（節點 ID）與 UI 狀態。 */
interface NavState {
  current: string | null
  renaming: string | null
  expanded: Set<string>
  switcherOpen: boolean
  open: (id: string | null) => void
  setRenaming: (id: string | null) => void
  toggle: (id: string, open?: boolean) => void
  setSwitcherOpen: (open: boolean) => void
}

export const useNav = create<NavState>((set) => ({
  current: null,
  renaming: null,
  expanded: new Set(),
  switcherOpen: false,
  open: (current) => set({ current }),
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
