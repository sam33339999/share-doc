// 側欄的寬度和收合狀態（每台裝置各自記，存在 localStorage）。
import { create } from 'zustand'

const KEY = 'sd:sidebar'
export const SIDEBAR_DEFAULT_WIDTH = 256
// 最窄要放得下頂端那排按鈕（新增 ×4、搜尋 ×2、我的任務：7 × 28 + 6 × 2 間距 + 16 padding + 1 邊框 = 225px，留一點餘裕）
export const SIDEBAR_MIN_WIDTH = 232
export const SIDEBAR_MAX_WIDTH = 480

export const clampSidebarWidth = (w: number) => Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Number.isFinite(w) ? w : SIDEBAR_DEFAULT_WIDTH)))

interface Saved {
  collapsed: boolean
  width: number
}

export function parseSidebar(raw: string | null): Saved {
  try {
    const v = JSON.parse(raw ?? '{}') as Partial<Saved>
    return { collapsed: v.collapsed === true, width: clampSidebarWidth(typeof v.width === 'number' ? v.width : SIDEBAR_DEFAULT_WIDTH) }
  } catch {
    return { collapsed: false, width: SIDEBAR_DEFAULT_WIDTH }
  }
}

function load(): Saved {
  try {
    return parseSidebar(localStorage.getItem(KEY))
  } catch {
    return parseSidebar(null)
  }
}

interface SidebarState extends Saved {
  toggle: () => void
  setCollapsed: (collapsed: boolean) => void
  /** 拖曳時一直呼叫；放開時再 save。 */
  setWidth: (width: number) => void
  save: () => void
}

export const useSidebar = create<SidebarState>((set, get) => {
  const save = () => {
    const { collapsed, width } = get()
    try {
      localStorage.setItem(KEY, JSON.stringify({ collapsed, width }))
    } catch {
      // 存不了就只在這次有效
    }
  }
  return {
    ...load(),
    toggle: () => {
      set((s) => ({ collapsed: !s.collapsed }))
      save()
    },
    setCollapsed: (collapsed) => {
      set({ collapsed })
      save()
    },
    setWidth: (width) => set({ width: clampSidebarWidth(width) }),
    save,
  }
})
