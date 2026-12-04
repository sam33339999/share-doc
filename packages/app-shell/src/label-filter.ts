// 側欄「依標籤篩選」：選了一個標籤，側欄就改成列出貼著它的筆記（不存檔，重開 App 回到整棵樹）。
// 筆記上的標籤、設定裡每個標籤的篇數點了都是設定這個（showLabel）。
import { create } from 'zustand'
import { useSettingsNav } from './settings-nav'
import { useSidebar } from './sidebar'

export const useLabelFilter = create<{ labelId: string | null; set(labelId: string | null): void }>((set) => ({
  labelId: null,
  set: (labelId) => set({ labelId }),
}))

/** 在側欄列出貼著這個標籤的筆記：側欄收著就展開、設定開著就關掉，結果才看得到。 */
export function showLabel(labelId: string) {
  useLabelFilter.getState().set(labelId)
  if (useSidebar.getState().collapsed) useSidebar.getState().setCollapsed(false)
  useSettingsNav.getState().setOpen(false)
}

/** 側欄色點的顏色（跟標籤的底色同一個色系，深一點才看得到）。Tailwind 要完整的 class 名稱，所以列出來。 */
const DOTS: Record<string, string> = {
  gray: 'bg-neutral-400',
  brown: 'bg-amber-700',
  orange: 'bg-orange-500',
  yellow: 'bg-yellow-500',
  green: 'bg-green-500',
  blue: 'bg-blue-500',
  purple: 'bg-purple-500',
  pink: 'bg-pink-500',
  red: 'bg-red-500',
}
export const dotClass = (color?: string) => DOTS[color ?? 'gray'] ?? DOTS.gray!
