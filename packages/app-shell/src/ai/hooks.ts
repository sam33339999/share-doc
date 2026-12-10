// AI 的 React hooks：key 有沒有存、筆記的自動分類。
import { aiOrigin, searchSlot, type AiConnectionInfo, type AiSlot } from '@share-doc/host-api'
import { nodesMap, readClassifySettings, readLabels, readSharedSkills, skillsMap, type SharedSkill } from '@share-doc/model'
import { useCallback, useEffect, useMemo, useRef } from 'react'
import { create } from 'zustand'
import type * as Y from 'yjs'
import { useHost } from '../host-context'
import { AUTO_DELAY_MS, classifyNote } from './classify'
import { KEY_OPTIONAL, type SearchTarget } from './search'
import { defaultGenerative, searchTarget, useAiSettings } from './settings'
import { enabledSkills, loadSkills, mergeSkills, resetSharedSkills, syncSharedSkills, useSharedSkills, useSkillPrefs, useSkills, type Skill } from './skills'

/** 每組儲存的連線（所有元件共用一份，儲存或刪掉之後大家一起更新）。undefined = 還沒讀到。 */
const useConnState = create<{ conn: Partial<Record<AiSlot, AiConnectionInfo | null>>; set(slot: AiSlot, v: AiConnectionInfo | null): void }>((set) => ({
  conn: {},
  set: (slot, v) => set((s) => ({ conn: { ...s.conn, [slot]: v } })),
}))

export function useAiConnection(slot: AiSlot) {
  const { host } = useHost()
  const conn = useConnState((s) => s.conn[slot])
  const setConn = useConnState((s) => s.set)
  const refresh = useCallback(() => void host.aiConnection(slot).then((v) => setConn(slot, v), () => setConn(slot, null)), [host, slot, setConn])
  useEffect(refresh, [refresh])
  return { conn, refresh, setConn: (v: AiConnectionInfo | null) => setConn(slot, v) }
}

const originOf = (baseUrl: string) => {
  try {
    return aiOrigin(baseUrl)
  } catch {
    return ''
  }
}

/** 連線的狀態：`none` 還沒儲存、`stale` Base URL 換了來源（要重新儲存）、`ready` 可以用。 */
export function connectionState(conn: AiConnectionInfo | null | undefined, baseUrl: string): 'none' | 'stale' | 'ready' {
  if (!conn) return 'none'
  return conn.origin === originOf(baseUrl) ? 'ready' : 'stale'
}

/** 生成模型能不能用：`loading` 還沒讀到、`setup` 還沒設定好（沒儲存連線、換了位址、沒填模型）、`ready`。 */
export function useGenerativeReady() {
  const conn = useAiSettings((s) => defaultGenerative(s))
  const { conn: saved } = useAiConnection('generative')
  const state = saved === undefined ? 'loading' : connectionState(saved, conn.baseUrl) === 'ready' && conn.model.trim() ? 'ready' : 'setup'
  return { state, conn } as const
}

/** 請「工作區 › 分類」開始估算批次分類（建議標籤建立完之後接著分類用）。`n` 每要求一次加一。 */
export const useClassifyBatchRequest = create<{ n: number; request(): void }>((set) => ({ n: 0, request: () => set((s) => ({ n: s.n + 1 })) }))

/** 決策模型能不能用（儲存了目前 Base URL 的連線、有 key）。null = 還沒讀到。 */
export function useDecisionReady(): boolean | null {
  const { conn } = useAiConnection('decision')
  const baseUrl = useAiSettings((s) => s.decision.baseUrl)
  if (conn === undefined) return null
  return connectionState(conn, baseUrl) === 'ready' && !!conn?.hasKey
}

/**
 * AI 對話能不能搜尋網路：開了網路搜尋、目前的引擎儲存了目前 Base URL 的連線、有 key（SearXNG 可以沒有）。
 * 能用時回傳搜尋的目標，不能用（或還沒讀到）是 null。
 */
export function useWebSearch(): { target: SearchTarget | null; enabled: boolean; ready: boolean } {
  const search = useAiSettings((s) => s.search)
  const { conn } = useAiConnection(searchSlot(search.engine))
  const target = searchTarget({ search })
  const ready = !!conn && connectionState(conn, target.baseUrl) === 'ready' && (conn.hasKey || KEY_OPTIONAL[search.engine])
  return { target: search.enabled && ready ? target : null, enabled: search.enabled, ready }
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
  const has = useDecisionReady()
  const decision = useAiSettings((s) => s.decision)
  const latest = useRef(decision)
  latest.current = decision
  // 清理函式在輸入改變時也會執行：用最新的值判斷還能不能送（例如權限剛被改成唯讀、key 剛被刪掉就不送）
  const allowed = useRef(false)
  allowed.current = !readOnly && !!has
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
    const schedule = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(run, autoDelay())
    }
    const onChange = (_e: Y.YTextEvent, tr: Y.Transaction) => {
      if (tr.local) schedule()
    }
    // 標題也算內容（送出的是標題＋正文）
    const node = nodesMap(ws).get(nodeId)
    const onNode = (e: Y.YMapEvent<unknown>, tr: Y.Transaction) => {
      if (tr.local && e.keysChanged.has('title')) schedule()
    }
    text.observe(onChange)
    node?.observe(onNode)
    return () => {
      alive = false
      text.unobserve(onChange)
      node?.unobserve(onNode)
      // 還在等（剛編輯完就換到別篇、關掉頁面）：馬上送，不然這次的編輯就不會被分類。
      // classifyNote 在送出之前就把內容讀好了，之後文件被釋放也沒關係
      if (timer) {
        clearTimeout(timer)
        if (allowed.current) run()
      }
    }
  }, [host, ws, nodeId, noteDoc, readOnly, has])
}

/**
 * 這台裝置看得到的 skill：這台裝置的（第一次用到時從 IndexedDB 讀進來）＋工作區同步的（見 useSharedSkillsSync）。
 * `active` 是對話會帶的（開著、沒有暫停）。
 */
export function useInstalledSkills(): { skills: Skill[]; active: Skill[]; pending: SharedSkill[]; loaded: boolean; paused: boolean } {
  const device = useSkills((s) => s.skills)
  const loaded = useSkills((s) => s.loaded)
  const shared = useSharedSkills((s) => s.skills)
  const pending = useSharedSkills((s) => s.pending)
  const off = useSkillPrefs((s) => s.off)
  const paused = useSkillPrefs((s) => s.paused)
  useEffect(() => void loadSkills(), [])
  const skills = useMemo(() => mergeSkills(device, shared, off), [device, shared, off])
  const active = useMemo(() => (paused ? [] : enabledSkills(skills)), [paused, skills])
  return { skills, active, pending, loaded, paused }
}

/** 內容還沒下載到時隔多久再試一次。 */
const SHARED_RETRY_MS = 4000

/**
 * 跟著工作區的 skill 清單（Workspace Doc 的 `skills`）：清單一變就重新準備，內容（blob）還沒同步到就隔一陣子再試。
 * 整個 App 只掛一次（AiCommands）。
 */
export function useSharedSkillsSync(doc: Y.Doc) {
  const { host } = useHost()
  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | null = null
    let running = false
    let again = false
    const run = async () => {
      if (running) {
        again = true
        return
      }
      running = true
      if (timer) clearTimeout(timer)
      timer = null
      try {
        const waiting = await syncSharedSkills(readSharedSkills(doc), async (id) => (await host.getBlob(id))?.data ?? null)
        if (alive && waiting) timer = setTimeout(() => void run(), SHARED_RETRY_MS)
      } finally {
        running = false
        if (alive && again) {
          again = false
          void run()
        }
      }
    }
    const map = skillsMap(doc)
    const onChange = () => void run()
    map.observeDeep(onChange)
    void run()
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
      map.unobserveDeep(onChange)
      resetSharedSkills()
    }
  }, [host, doc])
}
