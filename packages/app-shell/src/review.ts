// 複習在 UI 端的部分：工作區裡有哪些卡片、「我」的進度存在哪、記下一次複習。
// 語法在 packages/model/src/cards.ts，排程和儲存的格式在 packages/model/src/review.ts，設計見 docs/architecture.md 4.9。
import type { CardPage } from '@share-doc/host-api'
import {
  adoptReviews, LOCAL_REVIEWER, parseCards, readReviewDays, readReviewStates, recordReview, REVIEW_CARDS_KEY, REVIEW_DAYS_KEY, schedule,
  type Card, type CardState, type DayStat, type Grade,
} from '@share-doc/model'
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import * as Y from 'yjs'
import { useReadOnly } from './components/SyncPanel'
import { useHost } from './host-context'
import { useRelayAccount } from './presence'
import { useWorkspace } from './workspace-context'

/** 「複習」頁在網址裡的頁面 ID（不是檔案樹的節點；`:` 不會出現在節點 ID 裡）。 */
export const REVIEW_PAGE = ':review'

/** 一張卡片，加上它在哪一頁。 */
export interface ReviewCard extends Card {
  /** 筆記是節點 ID；資料列是 rowId。 */
  pageId: string
  pageTitle: string
  /** 資料列所屬的資料庫。 */
  dbId?: string
}

/** 工作區裡所有的卡片（Rust 的索引先篩出可能有卡片的頁面，這裡解析）。 */
export function cardsOf(pages: readonly CardPage[]): ReviewCard[] {
  return pages.flatMap((p) => parseCards(p.id, p.body).map((c) => ({ ...c, pageId: p.id, pageTitle: p.title, ...(p.dbId ? { dbId: p.dbId } : {}) })))
}

/** 所有卡片。打開、回到視窗、呼叫 refresh 時重新查；還沒查到是 null。 */
export function useReviewCards(): { cards: ReviewCard[] | null; refresh: () => void } {
  const { host, registry } = useHost()
  const [pages, setPages] = useState<CardPage[] | null>(null)
  const seq = useRef(0)
  const refresh = useCallback(() => {
    const my = ++seq.current
    void (async () => {
      await registry.flush()
      const list = await host.cardPages()
      if (my === seq.current) setPages(list)
    })().catch(() => {})
  }, [host, registry])
  useEffect(() => {
    refresh()
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [refresh])
  const cards = useMemo(() => (pages ? cardsOf(pages) : null), [pages])
  return { cards, refresh }
}

// 每天的複習次數依裝置分開記（見 model 的 review.ts），所以每台裝置要有一個固定的代號
const DEVICE_KEY = 'sd:review-device'
function deviceId(): string {
  let id = localStorage.getItem(DEVICE_KEY)
  if (!id) {
    id = Math.random().toString(36).slice(2, 10)
    localStorage.setItem(DEVICE_KEY, id)
  }
  return id
}

// 寫不進 Workspace Doc 的人（只能檢視、訪客）：進度放在只存在這台裝置的 Y.Doc（存成 localStorage 裡的一筆 update）
const localDocKey = (ws: string) => `sd:review:${ws}`
// 這台裝置曾經用「沒登入」的身分把進度寫進 Workspace Doc：之後登入了就搬到帳號底下
const localFlagKey = (ws: string) => `sd:review-local:${ws}`

const toBase64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(''))
const fromBase64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))

function openLocalDoc(ws: string): Y.Doc {
  const doc = new Y.Doc()
  try {
    const saved = localStorage.getItem(localDocKey(ws))
    if (saved) Y.applyUpdate(doc, fromBase64(saved))
  } catch {
    // 壞掉的資料：從頭開始
  }
  doc.on('update', () => localStorage.setItem(localDocKey(ws), toBase64(Y.encodeStateAsUpdate(doc))))
  return doc
}

export interface ReviewProgress {
  states: Map<string, CardState>
  days: Map<string, DayStat>
  /** 進度只存在這台裝置（只能檢視、訪客）。 */
  localOnly: boolean
  /** 記下一次複習，回傳卡片的新狀態。 */
  grade: (card: string, grade: Grade, now?: number) => CardState
}

/** 「我」的複習進度：能寫 Workspace Doc 就存在那裡（跟著同步，每個人各自一份），不然只存在這台裝置。 */
export function useReviewProgress(): ReviewProgress {
  const { doc: ws, info } = useWorkspace()
  const account = useRelayAccount()
  const localOnly = useReadOnly()
  const user = account?.id ?? LOCAL_REVIEWER
  const store = useMemo(() => (localOnly ? openLocalDoc(info.id) : ws), [localOnly, ws, info.id])
  useEffect(() => () => void (store !== ws && store.destroy()), [store, ws])

  // 沒登入時記的進度，登入之後搬到帳號底下（只有寫的那台裝置搬：共用的工作區裡 `local` 不一定是誰的）
  useEffect(() => {
    if (localOnly || !account || localStorage.getItem(localFlagKey(info.id)) !== '1') return
    adoptReviews(ws, LOCAL_REVIEWER, account.id)
    localStorage.removeItem(localFlagKey(info.id))
  }, [localOnly, account, ws, info.id])

  const [version, bump] = useReducer((x: number) => x + 1, 0)
  useEffect(() => {
    const maps = [store.getMap(REVIEW_CARDS_KEY), store.getMap(REVIEW_DAYS_KEY)]
    maps.forEach((m) => m.observe(bump))
    bump()
    return () => maps.forEach((m) => m.unobserve(bump))
  }, [store])

  const states = useMemo(() => readReviewStates(store, user), [store, user, version])
  const days = useMemo(() => readReviewDays(store, user), [store, user, version])
  const grade = useCallback(
    (card: string, g: Grade, now = Date.now()) => {
      const state = schedule(readReviewStates(store, user).get(card) ?? null, g, now)
      recordReview(store, { user, device: deviceId(), card, state, passed: g > 1 })
      if (!localOnly && user === LOCAL_REVIEWER) localStorage.setItem(localFlagKey(info.id), '1')
      return state
    },
    [store, user, localOnly, info.id],
  )
  return { states, days, localOnly, grade }
}

/** 一頁（一疊卡片）的數量。 */
export interface Deck {
  pageId: string
  title: string
  dbId?: string
  total: number
  due: number
  fresh: number
}

/** 依頁面分組（照標題的順序，跟 cards 一樣）。 */
export function decksOf(cards: readonly ReviewCard[], states: ReadonlyMap<string, CardState>, isDue: (s: CardState) => boolean): Deck[] {
  const out = new Map<string, Deck>()
  for (const c of cards) {
    const d = out.get(c.pageId) ?? { pageId: c.pageId, title: c.pageTitle, ...(c.dbId ? { dbId: c.dbId } : {}), total: 0, due: 0, fresh: 0 }
    const s = states.get(c.key)
    d.total++
    if (!s) d.fresh++
    else if (isDue(s)) d.due++
    out.set(c.pageId, d)
  }
  return [...out.values()]
}
