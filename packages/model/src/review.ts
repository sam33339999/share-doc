// 複習（間隔重複）：每張卡片下次什麼時候該複習、每個人的進度存在哪、複習頁的統計。設計見 docs/architecture.md 4.9。
//
// - 排程用 FSRS（ts-fsrs，預設參數）：每張卡片記「穩定度」（幾天後回想機率掉到 90%）和「難度」，
//   複習時依評分更新，下次排在回想機率掉到目標（90%）的那一天。以天為單位，沒有「10 分鐘後再來」的學習步驟；
//   答「忘了」的卡片由複習頁在同一輪後面再出現一次。
// - 進度存在 Workspace Doc，跟檔案樹一起同步、一起加密；每個人各自一份，用使用者 ID 當前綴放在同一個 Y.Map：
//   reviewCards: Y.Map<`<使用者>/<卡片>`, number[]>          每張卡片的狀態（packState）
//   reviewDays:  Y.Map<`<使用者>/<日期>/<裝置>`, [次數, 記得的次數]>   每天複習了幾次（連續天數、保留率用）
//   用一層的 Y.Map（不是每個人一個巢狀的 Y.Map）：兩台裝置同時第一次寫也不會互相蓋掉。
//   每天的次數依裝置分開記：同一個數字兩台裝置各自加一會少算。
// - 寫不進 Workspace Doc 的人（只能檢視、訪客）進度只存在那台裝置，由 UI 處理（app-shell 的 review.ts）。
import { fsrs, Rating, State, type Card as FsrsCard, type Grade as FsrsGrade, default_w } from 'ts-fsrs'
import type * as Y from 'yjs'
import { todayKey } from './calendar'
import type { Card, CardKind } from './cards'

export const REVIEW_CARDS_KEY = 'reviewCards'
export const REVIEW_DAYS_KEY = 'reviewDays'
/** 沒有 Relay 帳號時的使用者 ID。 */
export const LOCAL_REVIEWER = 'local'
/** 目標：排在回想機率掉到這裡的那一天。 */
export const TARGET_RETENTION = 0.9
/** 間隔到這麼多天算「熟了」（跟 Anki 一樣）。 */
export const MATURE_DAYS = 21
/** 一天最多開始幾張新卡片。 */
export const NEW_PER_DAY = 20

const DAY_MS = 86_400_000

/** 評分：1 忘了、2 有點難、3 記得、4 很簡單。 */
export type Grade = 1 | 2 | 3 | 4
export const GRADES: readonly Grade[] = [1, 2, 3, 4]

export interface CardState {
  /** 下次該複習的時間。 */
  due: number
  /** 穩定度：不複習的話，幾天後回想機率掉到 90%。 */
  stability: number
  /** 難度（1–10）。 */
  difficulty: number
  /** 上次複習的時間。 */
  last: number
  reps: number
  /** 忘了幾次。 */
  lapses: number
  /** 這次排的間隔（天）。 */
  interval: number
}

const scheduler = fsrs({ request_retention: TARGET_RETENTION, enable_fuzz: false, enable_short_term: false })

const toFsrs = (s: CardState | null, now: number): FsrsCard =>
  s
    ? {
        due: new Date(s.due), stability: s.stability, difficulty: s.difficulty, elapsed_days: 0, scheduled_days: s.interval,
        learning_steps: 0, reps: s.reps, lapses: s.lapses, state: State.Review, last_review: new Date(s.last),
      } as FsrsCard
    : ({ due: new Date(now), stability: 0, difficulty: 0, elapsed_days: 0, scheduled_days: 0, learning_steps: 0, reps: 0, lapses: 0, state: State.New } as FsrsCard)

const GRADE: Record<Grade, FsrsGrade> = { 1: Rating.Again, 2: Rating.Hard, 3: Rating.Good, 4: Rating.Easy }

/** 複習一次之後的狀態（`state` 是 null = 第一次看到這張卡片）。 */
export function schedule(state: CardState | null, grade: Grade, now = Date.now()): CardState {
  const c = scheduler.next(toFsrs(state, now), new Date(now), GRADE[grade]).card
  const interval = Math.max(1, c.scheduled_days)
  return {
    // 到期日算到「那一天」：下午複習的卡片，三天後一早就能複習
    due: now + interval * DAY_MS, stability: c.stability, difficulty: c.difficulty, last: now, reps: c.reps, lapses: c.lapses, interval,
  }
}

/** 四個評分各會排到幾天後（按鈕上顯示）。 */
export function previewIntervals(state: CardState | null, now = Date.now()): Record<Grade, number> {
  return Object.fromEntries(GRADES.map((g) => [g, schedule(state, g, now).interval])) as Record<Grade, number>
}

// FSRS-6 的遺忘曲線：R(t, S) = (1 + factor · t / S) ^ decay，t = S 時剛好是 90%
const DECAY = -default_w[20]!
const FACTOR = Math.pow(0.9, 1 / DECAY) - 1

/** 穩定度 `stability` 的卡片，過了 `days` 天還想得起來的機率（0–1）。 */
export function recallAfter(days: number, stability: number): number {
  if (!(stability > 0)) return 0
  return Math.pow(1 + (FACTOR * Math.max(0, days)) / stability, DECAY)
}

/** 這張卡片現在還想得起來的機率。 */
export const recallNow = (s: CardState, now = Date.now()) => recallAfter((now - s.last) / DAY_MS, s.stability)

/** 某個時間是哪一天（本地時區）。 */
export const dayOf = (ms: number) => todayKey(new Date(ms))

const addDays = (day: string, n: number) => {
  const [y, m, d] = day.split('-').map(Number)
  return todayKey(new Date(y!, m! - 1, d! + n))
}

// ── 儲存 ──

/** 存進 Y.Map 的樣子（數字陣列，比物件小）。 */
export const packState = (s: CardState): number[] => [Math.round(s.due), round(s.stability), round(s.difficulty), Math.round(s.last), s.reps, s.lapses, s.interval]
const round = (n: number) => Math.round(n * 10_000) / 10_000

export function unpackState(v: unknown): CardState | null {
  if (!Array.isArray(v) || v.length < 7 || v.some((x) => typeof x !== 'number' || !Number.isFinite(x))) return null
  const [due, stability, difficulty, last, reps, lapses, interval] = v as number[]
  return { due: due!, stability: stability!, difficulty: difficulty!, last: last!, reps: reps!, lapses: lapses!, interval: interval! }
}

export interface DayStat {
  reviews: number
  /** 其中記得的（評分不是「忘了」）。 */
  passed: number
}

const cardsMap = (ws: Y.Doc) => ws.getMap<number[]>(REVIEW_CARDS_KEY)
const daysMap = (ws: Y.Doc) => ws.getMap<number[]>(REVIEW_DAYS_KEY)

/** 某個人每張卡片的狀態（卡片 ID → 狀態）。 */
export function readReviewStates(ws: Y.Doc, user: string): Map<string, CardState> {
  const out = new Map<string, CardState>()
  const prefix = `${user}/`
  cardsMap(ws).forEach((v, k) => {
    if (!k.startsWith(prefix)) return
    const s = unpackState(v)
    if (s) out.set(k.slice(prefix.length), s)
  })
  return out
}

/** 某個人每天複習了幾次（所有裝置加起來）。 */
export function readReviewDays(ws: Y.Doc, user: string): Map<string, DayStat> {
  const out = new Map<string, DayStat>()
  const prefix = `${user}/`
  daysMap(ws).forEach((v, k) => {
    if (!k.startsWith(prefix) || !Array.isArray(v)) return
    const day = k.slice(prefix.length, prefix.length + 10)
    const cur = out.get(day) ?? { reviews: 0, passed: 0 }
    out.set(day, { reviews: cur.reviews + (Number(v[0]) || 0), passed: cur.passed + (Number(v[1]) || 0) })
  })
  return out
}

/** 記下一次複習：卡片的新狀態，和今天的次數。`device` 是這台裝置的代號。 */
export function recordReview(ws: Y.Doc, input: { user: string; device: string; card: string; state: CardState; passed: boolean; day?: string }) {
  const day = input.day ?? dayOf(input.state.last)
  ws.transact(() => {
    cardsMap(ws).set(`${input.user}/${input.card}`, packState(input.state))
    const key = `${input.user}/${day}/${input.device}`
    const cur = daysMap(ws).get(key)
    daysMap(ws).set(key, [(Number(cur?.[0]) || 0) + 1, (Number(cur?.[1]) || 0) + (input.passed ? 1 : 0)])
  })
}

/**
 * 把 `from` 的進度搬給 `to`（沒登入時記在 `local` 的，登入後變成自己帳號的）。
 * `to` 已經有的卡片留比較晚複習的那一份。回傳搬了幾張。
 */
export function adoptReviews(ws: Y.Doc, from: string, to: string): number {
  if (from === to) return 0
  let moved = 0
  ws.transact(() => {
    for (const map of [cardsMap(ws), daysMap(ws)]) {
      const isCards = map === cardsMap(ws)
      for (const k of [...map.keys()].filter((k) => k.startsWith(`${from}/`))) {
        const target = `${to}/${k.slice(from.length + 1)}`
        const v = map.get(k)!
        const existing = map.get(target)
        if (isCards) {
          if (!existing || (existing[3] ?? 0) < (v[3] ?? 0)) map.set(target, v)
          moved++
        } else map.set(target, existing ? [(existing[0] ?? 0) + (v[0] ?? 0), (existing[1] ?? 0) + (v[1] ?? 0)] : v)
        map.delete(k)
      }
    }
  })
  return moved
}

// ── 複習頁的統計 ──

export type CardStage = 'new' | 'young' | 'mature'

export const stageOf = (s: CardState | null | undefined): CardStage => (!s ? 'new' : s.interval >= MATURE_DAYS ? 'mature' : 'young')

/** 到期了沒：到期日是今天或更早（同一天裡不分時間）。 */
export const isDue = (s: CardState, today: string) => dayOf(s.due) <= today

export interface ReviewSummary {
  total: number
  /** 今天到期（含過期的）。 */
  due: number
  /** 還沒看過的。 */
  fresh: number
  /** 今天還能開始幾張新的。 */
  freshToday: number
  stages: Record<CardStage, number>
  kinds: Record<CardKind, number>
  /** 今天複習了幾次。 */
  doneToday: number
  /** 連續幾天有複習（今天還沒複習的話算到昨天）。 */
  streak: number
  /** 最近 30 天的保留率（記得的次數 ÷ 複習次數）；沒有複習過是 null。 */
  retention: number | null
  /** 最近 30 天複習了幾次。 */
  reviews30: number
  /** 接下來 14 天每天到期幾張（第一天是今天，含過期的）。 */
  forecast: { day: string; count: number }[]
  /** 最近 12 週每天複習幾次（從最早的那一天到今天）。 */
  activity: { day: string; reviews: number }[]
  /** 從現在起都不複習的話，複習過的卡片平均還想得起來多少（第 0–30 天）；沒有複習過的卡片時是空的。 */
  curve: { day: number; recall: number }[]
  /** 複習過的卡片的平均穩定度（天）。 */
  stability: number | null
}

export const FORECAST_DAYS = 14
export const ACTIVITY_DAYS = 84
export const CURVE_DAYS = 30

export function summarize(cards: readonly Pick<Card, 'key' | 'kind'>[], states: ReadonlyMap<string, CardState>, days: ReadonlyMap<string, DayStat>, now = Date.now()): ReviewSummary {
  const today = dayOf(now)
  const stages: Record<CardStage, number> = { new: 0, young: 0, mature: 0 }
  const kinds: Record<CardKind, number> = { qa: 0, cloze: 0, excerpt: 0 }
  const seen: CardState[] = []
  for (const c of cards) {
    const s = states.get(c.key)
    stages[stageOf(s)]++
    kinds[c.kind]++
    if (s) seen.push(s)
  }
  const due = seen.filter((s) => isDue(s, today)).length
  // 今天第一次複習的卡片（reps 是 1、上次複習在今天）算進今天的新卡片額度
  const startedToday = seen.filter((s) => s.reps === 1 && dayOf(s.last) === today).length

  const forecast = Array.from({ length: FORECAST_DAYS }, (_, i) => ({ day: addDays(today, i), count: 0 }))
  for (const s of seen) {
    const d = dayOf(s.due)
    const slot = d <= today ? forecast[0] : forecast.find((f) => f.day === d)
    if (slot) slot.count++
  }

  const activity = Array.from({ length: ACTIVITY_DAYS }, (_, i) => {
    const day = addDays(today, i - ACTIVITY_DAYS + 1)
    return { day, reviews: days.get(day)?.reviews ?? 0 }
  })

  let streak = 0
  for (let d = (days.get(today)?.reviews ?? 0) > 0 ? today : addDays(today, -1); (days.get(d)?.reviews ?? 0) > 0; d = addDays(d, -1)) streak++

  let reviews30 = 0
  let passed30 = 0
  for (let i = 0; i < 30; i++) {
    const s = days.get(addDays(today, -i))
    reviews30 += s?.reviews ?? 0
    passed30 += s?.passed ?? 0
  }

  const curve = seen.length
    ? Array.from({ length: CURVE_DAYS + 1 }, (_, day) => ({
        day,
        recall: seen.reduce((sum, s) => sum + recallAfter((now - s.last) / DAY_MS + day, s.stability), 0) / seen.length,
      }))
    : []

  return {
    total: cards.length,
    due,
    fresh: stages.new,
    freshToday: Math.min(stages.new, Math.max(0, NEW_PER_DAY - startedToday)),
    stages,
    kinds,
    doneToday: days.get(today)?.reviews ?? 0,
    streak,
    retention: reviews30 ? passed30 / reviews30 : null,
    reviews30,
    forecast,
    activity,
    curve,
    stability: seen.length ? seen.reduce((sum, s) => sum + s.stability, 0) / seen.length : null,
  }
}

/**
 * 這一輪要複習的卡片：先是到期的（最快忘掉的在前面），再是新的（照筆記裡的順序，最多到今天的額度）。
 */
export function reviewQueue<C extends Pick<Card, 'key'>>(cards: readonly C[], states: ReadonlyMap<string, CardState>, now = Date.now()): C[] {
  const today = dayOf(now)
  const due = cards
    .flatMap((c) => {
      const s = states.get(c.key)
      return s && isDue(s, today) ? [{ c, recall: recallNow(s, now) }] : []
    })
    .sort((a, b) => a.recall - b.recall)
    .map((x) => x.c)
  const startedToday = [...states.values()].filter((s) => s.reps === 1 && dayOf(s.last) === today).length
  const fresh = cards.filter((c) => !states.has(c.key)).slice(0, Math.max(0, NEW_PER_DAY - startedToday))
  return [...due, ...fresh]
}
