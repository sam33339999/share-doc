// 我的任務：指派給我的資料列（人員欄位）、日期快到的提醒、正文裡的待辦（`- [ ]`）。設計見 docs/architecture.md 4.6。
//
// - 「我」：連到自己 Relay 帳號的人員（people.ts 的 account）；沒有帳號時在「我的任務」頁選一個人員（記在這台裝置）。
// - 指派：人員欄位加了人的那個客戶端寫通知（watchAssignments → activity.ts 的 recordAssignment），跟留言一樣。
// - 完成：資料庫的**第一個核取方塊欄位**當作「完成」；沒有核取方塊欄位的資料庫，資料列一直算沒完成。
// - 日期提醒：沒完成、指派給我的資料列，日期欄位是明天、今天，或過期 7 天以內，就有一則提醒（dueReminders）。
//   不存在 activity（到期時不一定有人在線上），每個客戶端自己算；ID 固定，所以已讀可以跨裝置。
import * as Y from 'yjs'
import { DUE_PREFIX, type ActivityEntry } from './activity'
import { findMentions } from './comments'
import { readProps, rowsMap, TITLE_PROP, type PropDef } from './database'
import { dayKey } from './calendar'
import { rowLinkPath } from './links'

/** 過期幾天以內還提醒。 */
export const OVERDUE_REMIND_DAYS = 7

export interface AssignedRow {
  dbId: string
  rowId: string
  title: string
  /** 「完成」用的核取方塊欄位（資料庫的第一個核取方塊欄位）；沒有就是 null。 */
  doneProp: string | null
  done: boolean
  /** 有值的日期欄位（依欄位順序）。 */
  dates: { prop: string; name: string; value: string }[]
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

/** 資料庫的「完成」欄位：第一個核取方塊欄位。 */
export const doneProp = (props: PropDef[]) => props.find((p) => p.type === 'checkbox')?.id ?? null

/** 這個資料庫裡，人員欄位有 `mine` 其中一個人的資料列（依資料庫裡的順序）。 */
export function assignedRows(db: Y.Doc, dbId: string, mine: ReadonlySet<string>): AssignedRow[] {
  if (!mine.size) return []
  const props = readProps(db)
  const personProps = props.filter((p) => p.type === 'person')
  if (!personProps.length) return []
  const dateProps = props.filter((p) => p.type === 'date')
  const done = doneProp(props)
  const out: (AssignedRow & { order: string })[] = []
  rowsMap(db).forEach((m, rowId) => {
    if (!(m instanceof Y.Map)) return
    if (!personProps.some((p) => strings(m.get(p.id)).some((id) => mine.has(id)))) return
    out.push({
      dbId,
      rowId,
      title: String(m.get(TITLE_PROP) ?? ''),
      doneProp: done,
      done: done ? m.get(done) === true : false,
      dates: dateProps.flatMap((p) => {
        const v = m.get(p.id)
        return typeof v === 'string' && dayKey(v) ? [{ prop: p.id, name: p.name, value: v }] : []
      }),
      order: String(m.get('_order') ?? ''),
    })
  })
  return out.sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : a.rowId < b.rowId ? -1 : 1)).map(({ order: _, ...r }) => r)
}

const dayNumber = (day: string) => {
  const [y, m, d] = day.split('-').map(Number)
  return Date.UTC(y!, m! - 1, d!) / 86_400_000
}

/** 日期離今天幾天（明天是 1、昨天是 -1）。不是日期就是 null。 */
export function daysUntil(value: string, today: string): number | null {
  const day = dayKey(value)
  return day ? dayNumber(day) - dayNumber(today) : null
}

/** 我的任務頁的分組。 */
export type DueBucket = 'overdue' | 'today' | 'soon' | 'later' | 'none'

/** 依最早的日期分組：過期、今天、7 天內、之後、沒有日期。 */
export function dueBucket(row: Pick<AssignedRow, 'dates'>, today: string): DueBucket {
  const diffs = row.dates.map((d) => daysUntil(d.value, today)).filter((x): x is number => x !== null)
  if (!diffs.length) return 'none'
  const first = Math.min(...diffs)
  return first < 0 ? 'overdue' : first === 0 ? 'today' : first <= 7 ? 'soon' : 'later'
}

/**
 * 日期提醒（給某個帳號）：沒完成的資料列，日期是明天、今天、或過期 7 天以內。
 * 時間是到期前一天的 0 點（本地時區），新的在前跟其他通知一起排。
 */
export function dueReminders(
  rows: (AssignedRow & { dbTitle: string })[],
  userId: string,
  today: string,
  now = Date.now(),
): ActivityEntry[] {
  if (!userId) return []
  const out: ActivityEntry[] = []
  for (const r of rows) {
    if (r.done) continue
    for (const d of r.dates) {
      const diff = daysUntil(d.value, today)
      if (diff === null || diff > 1 || diff < -OVERDUE_REMIND_DAYS) continue
      const day = dayKey(d.value)!
      const [y, m, dd] = day.split('-').map(Number)
      out.push({
        id: `${DUE_PREFIX}${r.rowId}:${d.prop}:${day}`,
        kind: 'due',
        docId: r.rowId,
        dbId: r.dbId,
        page: rowLinkPath(r.dbTitle, r.title),
        prop: d.name,
        due: d.value,
        author: { id: '', name: '' },
        to: [userId],
        mentions: [],
        at: Math.min(now, new Date(y!, m! - 1, dd! - 1).getTime()),
        excerpt: '',
      })
    }
  }
  return out
}

/** 一次本地修改裡，人員欄位新加的人。 */
export interface Assignment {
  rowId: string
  propId: string
  added: string[]
}

/**
 * 監看資料庫的**本地**修改（別的裝置同步來的不算），人員欄位加了人就回報（新增的資料列也算）。
 * 改儲存格、看板拖曳、在看板某一欄新增、復原 / 重做都經過這裡，不用每個地方各自處理。回傳取消監看。
 */
export function watchAssignments(db: Y.Doc, cb: (list: Assignment[]) => void): () => void {
  const rows = rowsMap(db)
  const handler = (events: Y.YEvent<Y.AbstractType<unknown>>[], txn: Y.Transaction) => {
    if (!txn.local) return
    const person = new Set(readProps(db).filter((p) => p.type === 'person').map((p) => p.id))
    if (!person.size) return
    const out: Assignment[] = []
    for (const ev of events) {
      if (ev.target === rows) {
        // 新的資料列（同一個交易裡設定的值不會有自己的事件）
        ev.changes.keys.forEach((change, rowId) => {
          if (change.action === 'delete') return
          const m = rows.get(rowId)
          if (!(m instanceof Y.Map)) return
          for (const propId of person) {
            const added = [...new Set(strings(m.get(propId)))]
            if (added.length) out.push({ rowId, propId, added })
          }
        })
      } else if (ev.path.length === 1 && ev.target instanceof Y.Map) {
        const rowId = String(ev.path[0])
        ev.changes.keys.forEach((change, propId) => {
          if (!person.has(propId) || change.action === 'delete') return
          const before = new Set(change.action === 'update' ? strings(change.oldValue) : [])
          const added = [...new Set(strings((ev.target as Y.Map<unknown>).get(propId)))].filter((id) => !before.has(id))
          if (added.length) out.push({ rowId, propId, added })
        })
      }
    }
    if (out.length) cb(out)
  }
  rows.observeDeep(handler)
  return () => rows.unobserveDeep(handler)
}

// ── 正文裡的待辦（`- [ ]`） ──

/** 清單項目的核取方塊：`- [ ] 事情`、`* [x] 事情`、`1. [ ] 事情`。Rust 端（crates/core/src/tasks.rs）用一樣的規則。 */
const TASK_LINE = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\]\s)/

/** 這一行是待辦的話，回傳有沒有完成和內容；不是就是 null。 */
export function parseTaskLine(line: string): { done: boolean; text: string } | null {
  const m = TASK_LINE.exec(line)
  if (!m) return null
  return { done: m[2] !== ' ', text: line.slice(m[0].length).trim() }
}

/**
 * 把正文裡的某一行待辦打勾（或取消）。用內容找（從「我的任務」頁打勾時，正文可能已經被別人改過）：
 * 先找整行一樣的，沒有的話找內容一樣的（縮排、清單符號改過也找得到）；都只找狀態不同的第一個。找不到回傳 false。
 */
export function setTaskDone(text: Y.Text, line: string, done: boolean): boolean {
  const want = parseTaskLine(line)
  if (!want) return false
  const lines = text.toString().split('\n')
  const offsets: number[] = []
  lines.reduce((at, l) => (offsets.push(at), at + l.length + 1), 0)
  const candidates = lines.flatMap((l, i) => {
    const t = parseTaskLine(l)
    return t && t.done !== done && t.text === want.text ? [i] : []
  })
  const sameState = (l: string) => l.replace(TASK_LINE, (_, a: string, _m: string, c: string) => `${a} ${c}`)
  const i = candidates.find((i) => sameState(lines[i]!) === sameState(line)) ?? candidates[0]
  if (i === undefined) return false
  const at = offsets[i]! + TASK_LINE.exec(lines[i]!)![1]!.length
  const flip = () => {
    text.delete(at, 1)
    text.insert(at, done ? 'x' : ' ')
  }
  if (text.doc) text.doc.transact(flip)
  else flip()
  return true
}

/** 待辦裡有沒有 `@` 到這些名字其中一個（不分大小寫）。 */
export const mentionsAny = (text: string, names: string[]) => findMentions(text, names.filter((n) => n.trim()).map((name) => ({ name }))).length > 0
