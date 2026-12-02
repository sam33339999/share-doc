// 通知：存在 Workspace Doc，跟檔案樹一起同步、一起加密。設計見 docs/architecture.md 4.5。
//
// E2EE 下 Relay 看不到留言內容，所以通知由寫留言的那個客戶端產生：
// activity: Y.Array<ActivityEntry>                      誰在哪一頁留言、要通知誰
// activityRead: Y.Map<使用者 ID, Y.Map<通知 ID, 時間>>     已讀（同一個帳號的每台裝置一起）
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

export interface ActivityEntry {
  id: string
  /** 新的討論串或回覆。 */
  kind: 'comment' | 'reply'
  /** 留言所在的文件（筆記或資料列）。 */
  docId: string
  /** 資料列的話，是哪個資料庫（打開它用）。 */
  dbId?: string
  /** 留言當時的頁面標題（頁面刪掉、改名時的備用）。 */
  page: string
  threadId: string
  messageId: string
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
  /** 對這個人來說：被提到，或是他參與的討論串有新回覆。 */
  reason: 'mention' | 'reply'
  read: boolean
}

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

/** 某個人的通知（新的在前）。 */
export function notificationsFor(ws: Y.Doc, userId: string): Notification[] {
  if (!userId) return []
  const read = readMap(ws).get(userId)
  return activity(ws)
    .toArray()
    .filter((e) => e.to.includes(userId))
    .map((e) => ({ ...e, reason: e.mentions.includes(userId) ? ('mention' as const) : ('reply' as const), read: !!read?.has(e.id) }))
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
 * 清掉舊的通知（超過 90 天、或超過 1000 筆時最舊的），已讀紀錄也一起清。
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
  if (!drop.length) return 0
  const dropped = new Set(drop.map(({ e }) => e.id))
  ws.transact(() => {
    // 從後面刪，前面的索引才不會跑掉
    for (const { i } of [...drop].reverse()) arr.delete(i, 1)
    readMap(ws).forEach((m) => {
      if (!(m instanceof Y.Map)) return
      for (const id of [...m.keys()]) if (dropped.has(id)) m.delete(id)
    })
  })
  return drop.length
}

/** 討論串裡留過言的人（有帳號的）。 */
export const participantsOf = (messages: { author: CommentAuthor }[]) => [...new Set(messages.map((m) => m.author.id).filter(Boolean))]
