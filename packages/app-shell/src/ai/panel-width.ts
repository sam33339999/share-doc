// AI 面板的寬度（每台裝置各自記，存在 localStorage）。
import { create } from 'zustand'

const KEY = 'sd:ai-panel-width'
export const AI_PANEL_DEFAULT_WIDTH = 384
// 最窄要放得下標題那排（分頁、對話清單、新對話、關閉）和輸入框底下的按鈕
export const AI_PANEL_MIN_WIDTH = 300
export const AI_PANEL_MAX_WIDTH = 960
/** 最多佔視窗的幾成（留地方給正文）；CSS 的 max-width 用同一個數字。 */
export const AI_PANEL_MAX_RATIO = 0.6

/** viewport：視窗寬度；有給的話最寬只到它的六成（但不會比最窄還窄）。 */
export function clampAiPanelWidth(w: number, viewport?: number): number {
  const max = viewport ? Math.max(AI_PANEL_MIN_WIDTH, Math.min(AI_PANEL_MAX_WIDTH, viewport * AI_PANEL_MAX_RATIO)) : AI_PANEL_MAX_WIDTH
  return Math.round(Math.min(max, Math.max(AI_PANEL_MIN_WIDTH, Number.isFinite(w) ? w : AI_PANEL_DEFAULT_WIDTH)))
}

export function parseAiPanelWidth(raw: string | null): number {
  const n = raw === null || raw.trim() === '' ? Number.NaN : Number(raw)
  return clampAiPanelWidth(n)
}

function load(): number {
  try {
    return parseAiPanelWidth(localStorage.getItem(KEY))
  } catch {
    return AI_PANEL_DEFAULT_WIDTH
  }
}

interface AiPanelWidthState {
  width: number
  /** 拖曳時一直呼叫；放開時再 save。 */
  setWidth: (width: number) => void
  save: () => void
}

export const useAiPanelWidth = create<AiPanelWidthState>((set, get) => ({
  width: load(),
  setWidth: (width) => set({ width: clampAiPanelWidth(width, typeof window !== 'undefined' ? window.innerWidth : undefined) }),
  save: () => {
    try {
      localStorage.setItem(KEY, String(get().width))
    } catch {
      // 存不了就只在這次有效
    }
  },
}))
