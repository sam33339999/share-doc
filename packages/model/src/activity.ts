// 通知：存在 Workspace Doc，跟檔案樹一起同步、一起加密。設計見 docs/architecture.md 4.5。
//
// E2EE 下 Relay 看不到留言內容，所以通知由寫留言的那個客戶端產生：
// activity: Y.Array<ActivityEntry>                      誰在哪一頁留言、把資料列指派給誰、要通知誰
// activityRead: Y.Map<使用者 ID, Y.Map<通知 ID, 時間>>     已讀（同一個帳號的每台裝置一起）
//
// 日期到期的提醒不存在這裡：到期時不一定有人在線上寫通知，所以每個客戶端自己從資料算（tasks.ts 的 dueReminders），
// ID 是固定的（`due:…`），已讀一樣記在 activityRead。
import * as Y from 'yjs'
import type { CommentAuthor } from './comments'
import { newId } from './ids'

export const ACTIVITY_KEY = 'activity'
export const ACTIVITY_READ_KEY = 'activityRead'

/** 留多久、最多幾筆。 */
export const ACTIVITY_KEEP_MS = 90 * 24 * 60 * 60 * 1000
export const ACTIVITY_MAX = 1000
/** 通知裡的留言摘要最長幾個字。 */
const EXCERPT = 120

/**
 * comment / reply：新的討論串或回覆；assign：資料列的人員欄位加了人（v0.39）；
 * due：日期快到了（不存，由客戶端算出來，見 tasks.ts）。舊版的客戶端看到不認得的種類會當成回覆顯示。
 */
export type ActivityKind = 'comment' | 'reply' | 'assign' | 'due'

export interface ActivityEntry {
  id: string
  kind: ActivityKind
  /** 留言所在的文件（筆記或資料列）；assign / due 是資料列。 */
  docId: string
  /** 資料列的話，是哪個資料庫（打開它用）。 */
  dbId?: string
  /** 當時的頁面標題（頁面刪掉、改名時的備用）；資料列是「資料庫/列」。 */
  page: string
  /** 留言才有。 */
  threadId?: string
  messageId?: string
  /** assign / due：哪個欄位（名稱）。 */
  prop?: string
  /** due：日期欄位的值（YYYY-MM-DD 或 YYYY-MM-DDTHH:MM）。 */
  due?: string
  author: CommentAuthor
  /** 要通知的人（Relay 帳號 ID），不含作者自己。 */
  to: string[]
  /** 其中被 @ 提到的人。 */
  mentions: string[]
  at: number
  /** 留言的開頭。 */
  excerpt: string
}

export interface Notification extends ActivityEntry {
  /** 對這個人來說：被提到、他參與的討論串有新回覆、被指派、日期快到了。 */
  reason: 'mention' | 'reply' | 'assign' | 'due'
  read: boolean
}

/** 日期提醒的 ID 開頭（`due:<資料列>:<欄位>:<日期>`）。 */
export const DUE_PREFIX = 'due:'

const activity = (ws: Y.Doc) => ws.getArray<ActivityEntry>(ACTIVITY_KEY)
const readMap = (ws: Y.Doc) => ws.getMap<Y.Map<number>>(ACTIVITY_READ_KEY)

/** 留言之後：算出要通知誰（被提到的人 + 這個討論串之前留過言的人，不含自己），有人要通知才寫一筆。 */
export function recordComment(
  ws: Y.Doc,
  input: Omit<ActivityEntry, 'id' | 'to' | 'excerpt' | 'mentions' | 'at'> & { text: string; mentions: string[]; participants: string[]; at?: number },
): ActivityEntry | null {
  const me = input.author.id
  const mentions = [...new Set(input.mentions)].filter((id) => id && id !== me)
  const to = [...new Set([...mentions, ...input.participants])].filter((id) => id && id !== me)
  if (!to.length) return null
  const text = input.text.replace(/\s+/g, ' ').trim()
  const entry: ActivityEntry = {
    id: newId(),
    kind: input.kind,
    docId: input.docId,
    ...(input.dbId ? { dbId: input.dbId } : {}),
    page: input.page,
    threadId: input.threadId,
    messageId: input.messageId,
    author: input.author,
    to,
    mentions,
    at: input.at ?? Date.now(),
    excerpt: text.length > EXCERPT ? `${text.slice(0, EXCERPT)}…` : text,
  }
  activity(ws).push([entry])
  return entry
}

/** 資料列的人員欄位加了人之後：通知連到帳號的那些人（不含自己）。沒有人要通知就不寫。 */
export function recordAssignment(
  ws: Y.Doc,
  input: { docId: string; dbId: string; page: string; prop: string; author: CommentAuthor; to: string[]; at?: number },
): ActivityEntry | null {
  const to = [...new Set(input.to)].filter((id) => id && id !== input.author.id)
  if (!to.length) return null
  const entry: ActivityEntry = {
    id: newId(),
    kind: 'assign',
    docId: input.docId,
    dbId: input.dbId,
    page: input.page,
    prop: input.prop,
    author: input.author,
    to,
    mentions: [],
    at: input.at ?? Date.now(),
    excerpt: '',
  }
  activity(ws).push([entry])
  return entry
}

const reasonOf = (e: ActivityEntry, userId: string): Notification['reason'] =>
  e.kind === 'assign' || e.kind === 'due' ? e.kind : e.mentions.includes(userId) ? 'mention' : 'reply'

/** 某個人的通知（新的在前）。`derived`：客戶端自己算出來的（日期提醒），跟存著的一起排、一起看已讀。 */
export function notificationsFor(ws: Y.Doc, userId: string, derived: ActivityEntry[] = []): Notification[] {
  if (!userId) return []
  const read = readMap(ws).get(userId)
  return [...activity(ws).toArray(), ...derived]
    .filter((e) => e.to.includes(userId))
    .map((e) => ({ ...e, reason: reasonOf(e, userId), read: !!read?.has(e.id) }))
    .sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1))
}

/** 標成已讀（`ids` 沒給就是這個人全部的通知）。 */
export function markRead(ws: Y.Doc, userId: string, ids?: string[], at = Date.now()) {
  if (!userId) return
  const want = ids ?? notificationsFor(ws, userId).filter((n) => !n.read).map((n) => n.id)
  if (!want.length) return
  ws.transact(() => {
    const map = readMap(ws)
    let mine = map.get(userId)
    if (!(mine instanceof Y.Map)) {
      mine = new Y.Map<number>()
      map.set(userId, mine)
    }
    for (const id of want) if (!mine.has(id)) mine.set(id, at)
  })
}

/**
 * 清掉舊的通知（超過 90 天、或超過 1000 筆時最舊的），已讀紀錄也一起清；
 * 日期提醒（不存在 activity）的已讀紀錄超過 90 天也清掉。
 * 有編輯權限的客戶端打開工作區時做；好幾台同時清也沒關係（CRDT 的刪除不會衝突）。回傳清掉幾筆。
 */
export function pruneActivity(ws: Y.Doc, now = Date.now()): number {
  const arr = activity(ws)
  const items = arr.toArray()
  const cutoff = now - ACTIVITY_KEEP_MS
  const keepNewest = new Set(
    [...items].sort((a, b) => b.at - a.at).slice(0, ACTIVITY_MAX).filter((e) => e.at >= cutoff).map((e) => e.id),
  )
  const drop = items.map((e, i) => ({ e, i })).filter(({ e }) => !keepNewest.has(e.id))
  const dropped = new Set(drop.map(({ e }) => e.id))
  const staleRead: [Y.Map<number>, string][] = []
  readMap(ws).forEach((m) => {
    if (!(m instanceof Y.Map)) return
    m.forEach((at, id) => {
      if (dropped.has(id) || (id.startsWith(DUE_PREFIX) && at < cutoff)) staleRead.push([m, id])
    })
  })
  if (!drop.length && !staleRead.length) return 0
  ws.transact(() => {
    // 從後面刪，前面的索引才不會跑掉
    for (const { i } of [...drop].reverse()) arr.delete(i, 1)
    for (const [m, id] of staleRead) m.delete(id)
  })
  return drop.length
}

/** 討論串裡留過言的人（有帳號的）。 */
export const participantsOf = (messages: { author: CommentAuthor }[]) => [...new Set(messages.map((m) => m.author.id).filter(Boolean))]
