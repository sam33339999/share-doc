import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { markRead, notificationsFor, pruneActivity, recordAssignment, ACTIVITY_KEEP_MS } from '../src/activity'
import { addProp, addRow, initDatabase, setCell } from '../src/database'
import { accountsOf, addPerson, linkPerson, personForMember, readPeople } from '../src/people'
import {
  assignedRows, daysUntil, dueBucket, dueReminders, mentionsAny, parseTaskLine, setTaskDone, watchAssignments, type Assignment,
} from '../src/tasks'

function db() {
  const doc = new Y.Doc()
  initDatabase(doc, { title: '名稱', view: '表格' })
  const who = addProp(doc, { name: '負責人', type: 'person' })
  const due = addProp(doc, { name: '截止', type: 'date' })
  const done = addProp(doc, { name: '完成', type: 'checkbox' })
  const urgent = addProp(doc, { name: '急件', type: 'checkbox' })
  return { doc, who, due, done, urgent }
}

describe('人員連到帳號', () => {
  it('從成員挑人：已連的 → 同名沒連的（順便連上）→ 新增', () => {
    const ws = new Y.Doc()
    const amy = addPerson(ws, 'Amy')
    expect(personForMember(ws, { userId: 'u1', name: 'amy' })).toBe(amy)
    expect(readPeople(ws).find((p) => p.id === amy)?.account).toBe('u1')
    expect(personForMember(ws, { userId: 'u1', name: '改了名字' })).toBe(amy)
    const bob = personForMember(ws, { userId: 'u2', name: 'Bob' })
    expect(readPeople(ws).find((p) => p.id === bob)).toMatchObject({ name: 'Bob', account: 'u2' })
    // 同名但已經連到別的帳號：另外新增
    const amy2 = personForMember(ws, { userId: 'u3', name: 'Amy' })
    expect(amy2).not.toBe(amy)
    expect(accountsOf([amy, bob, amy, 'gone'], readPeople(ws))).toEqual(['u1', 'u2'])
    linkPerson(ws, amy, '')
    expect(readPeople(ws).find((p) => p.id === amy)?.account).toBe('')
  })
})

describe('指派', () => {
  it('只回報本地修改裡新加的人；新增的資料列也算；同步來的不算', () => {
    const { doc, who } = db()
    const seen: Assignment[][] = []
    const stop = watchAssignments(doc, (a) => seen.push(a))
    const row = addRow(doc, { [who]: ['p1'] })
    setCell(doc, row, who, ['p1', 'p2'])
    setCell(doc, row, who, ['p2'])
    setCell(doc, row, who, null)
    expect(seen).toEqual([[{ rowId: row, propId: who, added: ['p1'] }], [{ rowId: row, propId: who, added: ['p2'] }]])

    // 別的裝置的修改
    const other = new Y.Doc()
    Y.applyUpdate(other, Y.encodeStateAsUpdate(doc))
    setCell(other, row, who, ['p3'])
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(other))
    expect(seen).toHaveLength(2)

    stop()
    setCell(doc, row, who, ['p4'])
    expect(seen).toHaveLength(2)
  })

  it('寫一筆指派通知給連到帳號的人，不含自己', () => {
    const ws = new Y.Doc()
    const me = { id: 'u1', name: '甲' }
    expect(recordAssignment(ws, { docId: 'r', dbId: 'd', page: '任務/寫報告', prop: '負責人', author: me, to: ['u1'] })).toBeNull()
    recordAssignment(ws, { docId: 'r', dbId: 'd', page: '任務/寫報告', prop: '負責人', author: me, to: ['u2', 'u1', 'u2'], at: 3 })
    expect(notificationsFor(ws, 'u2')).toMatchObject([{ reason: 'assign', kind: 'assign', docId: 'r', dbId: 'd', prop: '負責人', to: ['u2'], read: false }])
    expect(notificationsFor(ws, 'u1')).toEqual([])
  })
})

describe('我的任務', () => {
  it('指派給我的資料列；第一個核取方塊是「完成」', () => {
    const { doc, who, due, done, urgent } = db()
    const a = addRow(doc, { title: 'A', [who]: ['me', 'x'], [due]: '2026-12-05', [urgent]: true })
    addRow(doc, { title: '別人的', [who]: ['x'] })
    const c = addRow(doc, { title: 'C', [who]: ['me'], [done]: true, [due]: 'bad' })
    expect(assignedRows(doc, 'd', new Set(['me']))).toEqual([
      { dbId: 'd', rowId: a, title: 'A', doneProp: done, done: false, dates: [{ prop: due, name: '截止', value: '2026-12-05' }] },
      { dbId: 'd', rowId: c, title: 'C', doneProp: done, done: true, dates: [] },
    ])
    expect(assignedRows(doc, 'd', new Set())).toEqual([])
  })

  it('依日期分組', () => {
    const at = (...values: string[]) => ({ dates: values.map((value) => ({ prop: 'p', name: 'n', value })) })
    expect(daysUntil('2026-12-04T09:00', '2026-12-03')).toBe(1)
    expect(daysUntil('2027-01-01', '2026-12-31')).toBe(1)
    expect(dueBucket(at(), '2026-12-03')).toBe('none')
    expect(dueBucket(at('2026-12-02'), '2026-12-03')).toBe('overdue')
    expect(dueBucket(at('2026-12-03'), '2026-12-03')).toBe('today')
    expect(dueBucket(at('2026-12-10'), '2026-12-03')).toBe('soon')
    expect(dueBucket(at('2026-12-11', '2026-12-03'), '2026-12-03')).toBe('today')
    expect(dueBucket(at('2026-12-11'), '2026-12-03')).toBe('later')
  })

  it('日期提醒：明天、今天、過期 7 天內；完成的不提醒；已讀跨裝置', () => {
    const row = (title: string, value: string, done = false) => ({
      dbId: 'd', dbTitle: '任務', rowId: title, title, doneProp: 'c', done, dates: [{ prop: 'due', name: '截止', value }],
    })
    const rows = [row('明天', '2026-12-04'), row('今天', '2026-12-03T15:00'), row('後天', '2026-12-05'), row('過期', '2026-11-26'), row('太久', '2026-11-25'), row('做完', '2026-12-03', true)]
    const now = new Date(2026, 11, 3, 10).getTime()
    const due = dueReminders(rows, 'u1', '2026-12-03', now)
    expect(due.map((d) => d.docId)).toEqual(['明天', '今天', '過期'])
    expect(due[0]).toMatchObject({ id: 'due:明天:due:2026-12-04', kind: 'due', page: '任務/明天', prop: '截止', due: '2026-12-04', to: ['u1'], at: new Date(2026, 11, 3).getTime() })
    expect(dueReminders(rows, '', '2026-12-03', now)).toEqual([])

    const ws = new Y.Doc()
    const list = notificationsFor(ws, 'u1', due)
    expect(list.map((n) => n.reason)).toEqual(['due', 'due', 'due'])
    markRead(ws, 'u1', [due[0]!.id], now)
    expect(notificationsFor(ws, 'u1', due).find((n) => n.id === due[0]!.id)?.read).toBe(true)
    // 已讀紀錄超過 90 天就清掉
    expect(pruneActivity(ws, now + ACTIVITY_KEEP_MS + 1)).toBe(0)
    expect(notificationsFor(ws, 'u1', due).find((n) => n.id === due[0]!.id)?.read).toBe(false)
  })
})

describe('正文裡的待辦', () => {
  it('認得待辦的寫法', () => {
    expect(parseTaskLine('- [ ] 寫報告')).toEqual({ done: false, text: '寫報告' })
    expect(parseTaskLine('  2. [x] 編號')).toEqual({ done: true, text: '編號' })
    expect(parseTaskLine('- [] 不是')).toBeNull()
    expect(mentionsAny('寫報告 @小明', ['小明'])).toBe(true)
    expect(mentionsAny('寫報告 小明', ['小明'])).toBe(false)
    expect(mentionsAny('寫報告 @小明', ['', ' '])).toBe(false)
  })

  it('打勾：先找整行一樣的，再找內容一樣的；只找狀態不同的', () => {
    const doc = new Y.Doc()
    const text = doc.getText('body')
    text.insert(0, '前言\n- [x] 一樣\n  - [ ] 縮排\n- [ ] 縮排\n- [ ] 一樣')
    expect(setTaskDone(text, '- [ ] 一樣', true)).toBe(true)
    expect(text.toString()).toBe('前言\n- [x] 一樣\n  - [ ] 縮排\n- [ ] 縮排\n- [x] 一樣')
    expect(setTaskDone(text, '- [ ] 一樣', true)).toBe(false)
    // 整行一樣的優先（不是第一個內容一樣的）
    expect(setTaskDone(text, '- [ ] 縮排', true)).toBe(true)
    expect(text.toString()).toBe('前言\n- [x] 一樣\n  - [ ] 縮排\n- [x] 縮排\n- [x] 一樣')
    // 縮排、符號改過也找得到
    expect(setTaskDone(text, '* [ ] 縮排', true)).toBe(true)
    expect(setTaskDone(text, '- [x] 一樣', false)).toBe(true)
    expect(text.toString()).toBe('前言\n- [ ] 一樣\n  - [x] 縮排\n- [x] 縮排\n- [x] 一樣')
    expect(setTaskDone(text, '不是待辦', true)).toBe(false)
  })
})
