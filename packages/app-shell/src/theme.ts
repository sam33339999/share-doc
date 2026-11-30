import { create } from 'zustand'

export type ThemeMode = 'light' | 'dark' | 'system'
const KEY = 'sd:theme'

function apply(mode: ThemeMode) {
  const dark = mode === 'dark' || (mode === 'system' && matchMedia('(prefers-color-scheme: dark)').matches)
  document.documentElement.classList.toggle('dark', dark)
}

export const useTheme = create<{ mode: ThemeMode; setMode: (m: ThemeMode) => void }>((set) => ({
  mode: ((typeof localStorage !== 'undefined' && localStorage.getItem(KEY)) as ThemeMode) || 'system',
  setMode: (mode) => {
    localStorage.setItem(KEY, mode)
    apply(mode)
    set({ mode })
  },
}))

export function initTheme() {
  apply(useTheme.getState().mode)
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => apply(useTheme.getState().mode))
}
