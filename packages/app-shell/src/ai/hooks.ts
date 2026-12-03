// AI 的 React hooks：key 有沒有存、筆記的自動分類。
import type { AiSlot } from '@share-doc/host-api'
import { readClassifySettings, readLabels } from '@share-doc/model'
import { useCallback, useEffect, useRef } from 'react'
import { create } from 'zustand'
import type * as Y from 'yjs'
import { useHost } from '../host-context'
import { AUTO_DELAY_MS, classifyNote } from './classify'
import { useAiSettings } from './settings'

/** 每組 key 有沒有存（所有元件共用一份，存了或刪了之後大家一起更新）。 */
const useKeyState = create<{ has: Partial<Record<AiSlot, boolean>>; set(slot: AiSlot, v: boolean): void }>((set) => ({
  has: {},
  set: (slot, v) => set((s) => ({ has: { ...s.has, [slot]: v } })),
}))

export function useAiKey(slot: AiSlot) {
  const { host } = useHost()
  const has = useKeyState((s) => s.has[slot] ?? null)
  const setHas = useKeyState((s) => s.set)
  const refresh = useCallback(() => void host.aiHasKey(slot).then((v) => setHas(slot, v), () => setHas(slot, false)), [host, slot, setHas])
  useEffect(refresh, [refresh])
  return { has, refresh }
}

/** 自動分類停止輸入多久後觸發（E2E 用 localStorage 的 `sd:classify-delay-ms` 縮短）。 */
function autoDelay(): number {
  const v = typeof localStorage !== 'undefined' ? Number(localStorage.getItem('sd:classify-delay-ms')) : NaN
  return Number.isFinite(v) && v > 0 ? v : AUTO_DELAY_MS
}

/**
 * 筆記頁：開了自動分類、這台裝置有決策模型的 key、可以編輯時，自己編輯完停下來一陣子就分類這篇。
 * 只聽本機的編輯（別人改的由別人的裝置分類，不搶著跑）。失敗不打擾使用者（只記在 console），下次編輯再試。
 */
export function useAutoClassify(ws: Y.Doc, nodeId: string, noteDoc: Y.Doc | null, readOnly: boolean) {
  const { host } = useHost()
  const { has } = useAiKey('decision')
  const decision = useAiSettings((s) => s.decision)
  const latest = useRef(decision)
  latest.current = decision
  useEffect(() => {
    if (!noteDoc || readOnly || !has) return
    const text = noteDoc.getText('body')
    let timer: ReturnType<typeof setTimeout> | null = null
    let alive = true
    const run = () => {
      timer = null
      if (!readClassifySettings(ws).enabled || !readLabels(ws).some((l) => l.auto)) return
      void classifyNote(host, ws, nodeId, noteDoc, latest.current).then(
        // 上一次還沒回來：等一下再試，最新的內容才不會漏掉
        (r) => r.outcome === 'busy' && alive && !timer && (timer = setTimeout(run, autoDelay())),
        (e) => console.warn('[classify] 自動分類失敗', e),
      )
    }
    const onChange = (_e: Y.YTextEvent, tr: Y.Transaction) => {
      if (!tr.local) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(run, autoDelay())
    }
    text.observe(onChange)
    return () => {
      alive = false
      text.unobserve(onChange)
      if (timer) clearTimeout(timer)
    }
  }, [host, ws, nodeId, noteDoc, readOnly, has])
}
