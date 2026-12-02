import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { ACTIVITY_KEEP_MS, ACTIVITY_MAX, markRead, notificationsFor, participantsOf, pruneActivity, recordComment } from '../src/activity'

const 甲 = { id: 'u1', name: '甲' }
const base = { docId: 'd', page: '頁面', threadId: 't', messageId: 'm', author: 甲 }

describe('通知', () => {
  it('通知被提到的人和參與過的人，不含自己；沒有人要通知就不寫', () => {
    const ws = new Y.Doc()
    expect(recordComment(ws, { ...base, kind: 'comment', text: '自言自語', mentions: [], participants: ['u1'] })).toBeNull()
    const e = recordComment(ws, { ...base, kind: 'reply', text: '@乙 看一下\n第二行', mentions: ['u2', 'u1'], participants: ['u1', 'u3', 'u2'], at: 5 })!
    expect(e).toMatchObject({ to: ['u2', 'u3'], mentions: ['u2'], excerpt: '@乙 看一下 第二行', at: 5 })
    expect(notificationsFor(ws, 'u2')[0]).toMatchObject({ reason: 'mention', read: false })
    expect(notificationsFor(ws, 'u3')[0]).toMatchObject({ reason: 'reply', read: false })
    expect(notificationsFor(ws, 'u1')).toEqual([])
    expect(notificationsFor(ws, '')).toEqual([])
  })

  it('新的在前；已讀（單筆、全部）；同一個帳號的另一台裝置也看到已讀', () => {
    const ws = new Y.Doc()
    const a = recordComment(ws, { ...base, kind: 'comment', text: 'a', mentions: ['u2'], participants: [], at: 1 })!
    const b = recordComment(ws, { ...base, kind: 'reply', text: 'b', mentions: [], participants: ['u2'], at: 2 })!
    expect(notificationsFor(ws, 'u2').map((n) => n.id)).toEqual([b.id, a.id])
    markRead(ws, 'u2', [a.id])
    expect(notificationsFor(ws, 'u2').map((n) => n.read)).toEqual([false, true])
    const other = new Y.Doc()
    Y.applyUpdate(other, Y.encodeStateAsUpdate(ws))
    markRead(other, 'u2')
    Y.applyUpdate(ws, Y.encodeStateAsUpdate(other))
    expect(notificationsFor(ws, 'u2').every((n) => n.read)).toBe(true)
  })

  it('清掉超過 90 天的、超過上限時最舊的，已讀紀錄一起清', () => {
    const ws = new Y.Doc()
    const now = 10 * ACTIVITY_KEEP_MS
    const old = recordComment(ws, { ...base, kind: 'comment', text: 'old', mentions: ['u2'], participants: [], at: now - ACTIVITY_KEEP_MS - 1 })!
    const fresh = recordComment(ws, { ...base, kind: 'comment', text: 'new', mentions: ['u2'], participants: [], at: now - 1 })!
    markRead(ws, 'u2', [old.id, fresh.id])
    expect(pruneActivity(ws, now)).toBe(1)
    expect(notificationsFor(ws, 'u2').map((n) => n.id)).toEqual([fresh.id])
    expect([...ws.getMap<Y.Map<number>>('activityRead').get('u2')!.keys()]).toEqual([fresh.id])
    expect(pruneActivity(ws, now)).toBe(0)

    ws.transact(() => {
      for (let i = 0; i < ACTIVITY_MAX + 5; i++) recordComment(ws, { ...base, kind: 'reply', text: String(i), mentions: [], participants: ['u3'], at: now - 1000 + i })
    })
    pruneActivity(ws, now)
    expect(ws.getArray('activity').length).toBe(ACTIVITY_MAX)
    // 留下的是最新的
    expect(notificationsFor(ws, 'u3')[0]!.excerpt).toBe(String(ACTIVITY_MAX + 4))
  })

  it('參與者：有帳號的作者', () => {
    expect(participantsOf([{ author: 甲 }, { author: { id: '', name: '訪客' } }, { author: 甲 }, { author: { id: 'u2', name: '乙' } }])).toEqual(['u1', 'u2'])
  })
})
