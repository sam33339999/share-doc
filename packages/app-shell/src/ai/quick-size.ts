// AI 懸浮視窗（連按兩次 Ctrl/⌘+P）的大小（每台裝置各自記，存在 localStorage）。
import { create } from 'zustand'

export interface AiQuickSize {
  width: number
  height: number
}

const KEY = 'sd:ai-quick-size'
export const AI_QUICK_DEFAULT_SIZE: AiQuickSize = { width: 880, height: 640 }
// 最小要放得下標題那排（附上目前頁面、新對話、停靠）和輸入框底下的按鈕、幾行回答
export const AI_QUICK_MIN_SIZE: AiQuickSize = { width: 480, height: 320 }
/** 最多佔視窗的幾成；CSS 的 max-width／max-height 用同一組數字（視窗離上緣 8vh，下面留一點邊）。 */
export const AI_QUICK_MAX_RATIO = { width: 0.95, height: 0.86 }

const clamp1 = (n: number, min: number, fallback: number, viewport: number | undefined, ratio: number) => {
  const max = viewport ? Math.max(min, viewport * ratio) : Number.POSITIVE_INFINITY
  return Math.round(Math.min(max, Math.max(min, Number.isFinite(n) ? n : fallback)))
}

/** viewport：視窗大小；有給的話最大只到它的幾成（但不會比最小還小）。 */
export function clampAiQuickSize(size: { width: number; height: number }, viewport?: { width: number; height: number }): AiQuickSize {
  return {
    width: clamp1(size.width, AI_QUICK_MIN_SIZE.width, AI_QUICK_DEFAULT_SIZE.width, viewport?.width, AI_QUICK_MAX_RATIO.width),
    height: clamp1(size.height, AI_QUICK_MIN_SIZE.height, AI_QUICK_DEFAULT_SIZE.height, viewport?.height, AI_QUICK_MAX_RATIO.height),
  }
}

export function parseAiQuickSize(raw: string | null): AiQuickSize {
  if (!raw) return AI_QUICK_DEFAULT_SIZE
  try {
    const v = JSON.parse(raw) as { width?: unknown; height?: unknown } | null
    if (!v || typeof v !== 'object') return AI_QUICK_DEFAULT_SIZE
    return clampAiQuickSize({ width: typeof v.width === 'number' ? v.width : Number.NaN, height: typeof v.height === 'number' ? v.height : Number.NaN })
  } catch {
    return AI_QUICK_DEFAULT_SIZE
  }
}

function load(): AiQuickSize {
  try {
    return parseAiQuickSize(localStorage.getItem(KEY))
  } catch {
    return AI_QUICK_DEFAULT_SIZE
  }
}

interface AiQuickSizeState extends AiQuickSize {
  /** 拖曳時一直呼叫；放開時再 save。 */
  setSize: (size: AiQuickSize) => void
  save: () => void
}

export const useAiQuickSize = create<AiQuickSizeState>((set, get) => ({
  ...load(),
  setSize: (size) => set(clampAiQuickSize(size, typeof window !== 'undefined' ? { width: window.innerWidth, height: window.innerHeight } : undefined)),
  save: () => {
    try {
      const { width, height } = get()
      localStorage.setItem(KEY, JSON.stringify({ width, height }))
    } catch {
      // 存不了就只在這次有效
    }
  },
}))
