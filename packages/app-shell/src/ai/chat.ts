// AI 對話的狀態：側邊面板（每一頁一串對話）和懸浮視窗（一串）。只放在記憶體裡，不存檔、不同步：
// 重新整理或關掉 App 就沒了（對話可能包含頁面內容，不想不知不覺留在磁碟上）。
import type { Host } from '@share-doc/host-api'
import { create } from 'zustand'
import { streamChat } from './client'
import type { ChatMessage, ChatStop, GenerativeTarget } from './protocols'

export interface ChatTurn {
  id: string
  role: 'user' | 'assistant'
  content: string
  /** 只有助理的回合有：`streaming` 還在產生、`stopped` 使用者按了停止、`error` 失敗（`error` 是訊息）。 */
  status?: 'streaming' | 'done' | 'stopped' | 'error'
  error?: string
  stop?: ChatStop
}

const PANEL_KEY = 'sd:ai-panel'
/** 懸浮視窗的那一串對話。 */
export const QUICK_THREAD = 'quick'
/** 側邊面板：每個工作區的每一頁一串（沒有打開頁面時是 `none`）。 */
export const pageThread = (workspace: string, page: string | null) => `page:${workspace}:${page ?? 'none'}`

interface ChatState {
  /** 側邊面板開著嗎（記在這台裝置）。 */
  panelOpen: boolean
  quickOpen: boolean
  /** 打開懸浮視窗時預先填入的字（從快速切換按第二次過來時，帶著在那邊打的字）。 */
  quickSeed: string | null
  threads: Record<string, ChatTurn[]>
  busy: Record<string, boolean>
  setPanelOpen(open: boolean): void
  setQuickOpen(open: boolean, seed?: string | null): void
}

const stored = () => typeof localStorage !== 'undefined' && localStorage.getItem(PANEL_KEY) === '1'

export const useAiChat = create<ChatState>((set) => ({
  panelOpen: stored(),
  quickOpen: false,
  quickSeed: null,
  threads: {},
  busy: {},
  setPanelOpen(panelOpen) {
    if (typeof localStorage !== 'undefined') {
      if (panelOpen) localStorage.setItem(PANEL_KEY, '1')
      else localStorage.removeItem(PANEL_KEY)
    }
    set({ panelOpen })
  },
  setQuickOpen: (quickOpen, seed = null) => set({ quickOpen, quickSeed: quickOpen ? seed : null }),
}))

const controllers = new Map<string, AbortController>()
let seq = 0
const newId = () => `t${Date.now().toString(36)}${++seq}`

const patchTurn = (key: string, id: string, f: (t: ChatTurn) => ChatTurn) =>
  useAiChat.setState((s) => {
    const list = s.threads[key]
    if (!list?.some((t) => t.id === id)) return {}
    return { threads: { ...s.threads, [key]: list.map((t) => (t.id === id ? f(t) : t)) } }
  })

/** 要送給模型的歷史：有內容的回合（失敗、被清空的助理回合不送）。 */
export function historyOf(turns: readonly ChatTurn[]): ChatMessage[] {
  return turns.filter((t) => t.content.trim()).map((t) => ({ role: t.role, content: t.content }))
}

export interface SendOptions {
  host: Host
  target: GenerativeTarget
  /** 送出的當下才準備系統提示（讀目前頁面的內容）。 */
  system: () => Promise<string> | string
}

/**
 * 送出一則訊息，回答串流進同一串對話。這一串還在回答時不送（回傳 false）。
 * 不會丟出錯誤：失敗記在助理的那一回合上。
 */
export async function sendChat(key: string, text: string, opts: SendOptions): Promise<boolean> {
  const content = text.trim()
  if (!content || useAiChat.getState().busy[key]) return false
  const user: ChatTurn = { id: newId(), role: 'user', content }
  const reply: ChatTurn = { id: newId(), role: 'assistant', content: '', status: 'streaming' }
  const before = useAiChat.getState().threads[key] ?? []
  useAiChat.setState((s) => ({ threads: { ...s.threads, [key]: [...before, user, reply] }, busy: { ...s.busy, [key]: true } }))
  const ctrl = new AbortController()
  controllers.set(key, ctrl)
  try {
    const system = await opts.system()
    const r = await streamChat(
      opts.host,
      opts.target,
      { system, messages: [...historyOf(before), { role: 'user', content }] },
      (delta) => patchTurn(key, reply.id, (t) => ({ ...t, content: t.content + delta })),
      ctrl.signal,
    )
    patchTurn(key, reply.id, (t) => ({ ...t, status: r.aborted ? 'stopped' : 'done', stop: r.stop }))
  } catch (e) {
    patchTurn(key, reply.id, (t) => ({ ...t, status: 'error', error: e instanceof Error ? e.message : String(e) }))
  } finally {
    // 中途被清掉（clearChat）的話，這一串可能已經開始下一次了：不要動它的狀態
    if (controllers.get(key) === ctrl) {
      controllers.delete(key)
      useAiChat.setState((s) => ({ busy: { ...s.busy, [key]: false } }))
    }
  }
  return true
}

/** 停止這一串正在產生的回答（已經收到的文字保留）。 */
export function stopChat(key: string) {
  controllers.get(key)?.abort()
}

/** 清掉這一串對話（還在回答的話先停止）。 */
export function clearChat(key: string) {
  stopChat(key)
  controllers.delete(key)
  useAiChat.setState((s) => {
    const { [key]: _gone, ...threads } = s.threads
    return { threads, busy: { ...s.busy, [key]: false } }
  })
}
