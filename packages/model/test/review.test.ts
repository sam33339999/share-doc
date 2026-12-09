import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import {
  adoptReviews, dayOf, isDue, NEW_PER_DAY, packState, previewIntervals, readReviewDays, readReviewStates, recallAfter, recallNow, recordReview,
  reviewQueue, schedule, stageOf, summarize, unpackState, type CardState,
} from '../src/review'

const DAY = 86_400_000
const NOW = new Date(2026, 11, 9, 10).getTime()

describe('排程（FSRS）', () => {
  it('新卡片：評分越好排得越遠，至少一天', () => {
    const next = previewIntervals(null, NOW)
    expect(next[1]).toBe(1)
    expect(next[1]).toBeLessThanOrEqual(next[2])
    expect(next[2]).toBeLessThan(next[3])
    expect(next[3]).toBeLessThan(next[4])
    const s = schedule(null, 3, NOW)
    expect(s).toMatchObject({ reps: 1, lapses: 0, last: NOW, due: NOW + s.interval * DAY })
  })

  it('每次記得，間隔越拉越長；忘了就縮回來、記一次忘記', () => {
    let s = schedule(null, 3, NOW)
    const intervals = [s.interval]
    for (let i = 0; i < 4; i++) {
      s = schedule(s, 3, s.due)
      intervals.push(s.interval)
    }
    expect(intervals).toEqual([...intervals].sort((a, b) => a - b))
    expect(intervals.at(-1)).toBeGreaterThan(30)
    const lapsed = schedule(s, 1, s.due)
    expect(lapsed.interval).toBeLessThan(s.interval)
    expect(lapsed.lapses).toBe(1)
    expect(lapsed.stability).toBeLessThan(s.stability)
  })

  it('遺忘曲線：剛複習完是 100%，過了「穩定度」那麼多天是 90%，之後繼續掉', () => {
    expect(recallAfter(0, 10)).toBe(1)
    expect(recallAfter(10, 10)).toBeCloseTo(0.9, 6)
    expect(recallAfter(100, 10)).toBeLessThan(0.7)
    expect(recallAfter(5, 0)).toBe(0)
    const s = schedule(null, 3, NOW)
    // 排在回想機率掉到 90% 附近的那一天（間隔取整數天）
    expect(recallNow(s, s.due)).toBeGreaterThan(0.85)
    expect(recallNow(s, s.due)).toBeLessThan(0.95)
  })

  it('狀態存成數字陣列，讀回來一樣', () => {
    const s = schedule(schedule(null, 3, NOW), 2, NOW + 3 * DAY)
    const back = unpackState(packState(s))!
    expect(back.due).toBe(s.due)
    expect(back.stability).toBeCloseTo(s.stability, 3)
    expect(back).toMatchObject({ reps: 2, interval: s.interval, last: s.last })
    expect(unpackState([1, 2])).toBeNull()
    expect(unpackState('x')).toBeNull()
  })
})

describe('進度存在 Workspace Doc', () => {
  it('每個人各自一份；每天的次數所有裝置加起來', () => {
    const ws = new Y.Doc()
    const s = schedule(null, 3, NOW)
    recordReview(ws, { user: 'amy', device: 'd1', card: 'k1', state: s, passed: true })
    recordReview(ws, { user: 'amy', device: 'd2', card: 'k2', state: schedule(null, 1, NOW), passed: false })
    recordReview(ws, { user: 'bob', device: 'd1', card: 'k1', state: schedule(null, 4, NOW), passed: true })
    expect([...readReviewStates(ws, 'amy').keys()].sort()).toEqual(['k1', 'k2'])
    expect(readReviewStates(ws, 'bob').get('k1')!.interval).toBeGreaterThan(s.interval)
    expect(readReviewDays(ws, 'amy')).toEqual(new Map([[dayOf(NOW), { reviews: 2, passed: 1 }]]))
    expect(readReviewDays(ws, 'bob')).toEqual(new Map([[dayOf(NOW), { reviews: 1, passed: 1 }]]))
    expect(readReviewStates(ws, 'am').size).toBe(0)
  })

  it('兩台裝置離線各自複習，合併後都在', () => {
    const a = new Y.Doc()
    const b = new Y.Doc()
    recordReview(a, { user: 'amy', device: 'd1', card: 'k1', state: schedule(null, 3, NOW), passed: true })
    recordReview(b, { user: 'amy', device: 'd2', card: 'k2', state: schedule(null, 3, NOW), passed: true })
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b))
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a))
    for (const doc of [a, b]) {
      expect(readReviewStates(doc, 'amy').size).toBe(2)
      expect(readReviewDays(doc, 'amy').get(dayOf(NOW))).toEqual({ reviews: 2, passed: 2 })
    }
  })

  it('登入之後把沒登入時的進度搬到帳號底下', () => {
    const ws = new Y.Doc()
    recordReview(ws, { user: 'local', device: 'd1', card: 'k1', state: schedule(null, 3, NOW), passed: true })
    recordReview(ws, { user: 'local', device: 'd1', card: 'k2', state: schedule(null, 3, NOW), passed: true })
    const newer = schedule(null, 4, NOW + DAY)
    recordReview(ws, { user: 'amy', device: 'd9', card: 'k2', state: newer, passed: true, day: dayOf(NOW) })
    expect(adoptReviews(ws, 'local', 'amy')).toBe(2)
    expect(readReviewStates(ws, 'local').size).toBe(0)
    expect(readReviewStates(ws, 'amy').get('k2')!.interval).toBe(newer.interval)
    expect(readReviewDays(ws, 'amy').get(dayOf(NOW))).toEqual({ reviews: 3, passed: 3 })
    expect(readReviewDays(ws, 'local').size).toBe(0)
  })
})

describe('複習頁的統計', () => {
  const cards = [
    { key: 'new1', kind: 'qa' as const }, { key: 'new2', kind: 'cloze' as const }, { key: 'due', kind: 'qa' as const },
    { key: 'later', kind: 'excerpt' as const }, { key: 'mature', kind: 'qa' as const },
  ]
  const state = (over: Partial<CardState>): CardState => ({ due: NOW, stability: 5, difficulty: 5, last: NOW - 5 * DAY, reps: 3, lapses: 0, interval: 5, ...over })
  const states = new Map<string, CardState>([
    ['due', state({ due: NOW - 2 * DAY })],
    ['later', state({ due: NOW + 3 * DAY })],
    ['mature', state({ due: NOW + 40 * DAY, interval: 45, stability: 45 })],
    ['gone', state({})], // 卡片已經從筆記刪掉，不算
  ])
  const days = new Map([
    [dayOf(NOW - DAY), { reviews: 4, passed: 3 }], [dayOf(NOW - 2 * DAY), { reviews: 6, passed: 6 }], [dayOf(NOW - 4 * DAY), { reviews: 1, passed: 0 }],
  ])

  it('數量、階段、種類、預估、連續天數、保留率', () => {
    const s = summarize(cards, states, days, NOW)
    expect(s).toMatchObject({ total: 5, due: 1, fresh: 2, freshToday: 2, doneToday: 0, streak: 2, reviews30: 11 })
    expect(s.stages).toEqual({ new: 2, young: 2, mature: 1 })
    expect(s.kinds).toEqual({ qa: 3, cloze: 1, excerpt: 1 })
    expect(s.retention).toBeCloseTo(9 / 11)
    expect(s.forecast).toHaveLength(14)
    expect(s.forecast.map((f) => f.count)).toEqual([1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
    expect(s.forecast[0]!.day).toBe(dayOf(NOW))
    expect(s.activity).toHaveLength(84)
    expect(s.activity.at(-1)).toEqual({ day: dayOf(NOW), reviews: 0 })
    expect(s.activity.at(-2)!.reviews).toBe(4)
    expect(s.curve).toHaveLength(31)
    expect(s.curve[0]!.recall).toBeGreaterThan(s.curve[30]!.recall)
    expect(s.stability).toBeCloseTo((5 + 5 + 45) / 3)
  })

  it('今天複習過就把今天算進連續天數；沒有卡片、沒有紀錄時是空的', () => {
    expect(summarize(cards, states, new Map([...days, [dayOf(NOW), { reviews: 1, passed: 1 }]]), NOW)).toMatchObject({ streak: 3, doneToday: 1 })
    expect(summarize([], new Map(), new Map(), NOW)).toMatchObject({ total: 0, due: 0, streak: 0, retention: null, curve: [], stability: null })
  })

  it('這一輪的順序：到期的（快忘掉的在前）再新的；新卡片一天有上限', () => {
    expect(reviewQueue(cards, states, NOW).map((c) => c.key)).toEqual(['due', 'new1', 'new2'])
    const many = Array.from({ length: NEW_PER_DAY + 5 }, (_, i) => ({ key: `n${i}` }))
    expect(reviewQueue(many, new Map(), NOW)).toHaveLength(NEW_PER_DAY)
    // 今天已經開始了 3 張
    const started = new Map(['a', 'b', 'c'].map((k) => [k, state({ reps: 1, last: NOW - 1000, due: NOW + DAY })]))
    expect(reviewQueue(many, started, NOW)).toHaveLength(NEW_PER_DAY - 3)
    expect(isDue(state({ due: NOW + 60_000 }), dayOf(NOW))).toBe(true)
    expect(stageOf(null)).toBe('new')
  })
})
