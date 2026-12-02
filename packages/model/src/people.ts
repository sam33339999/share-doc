// 人員清單（person 欄位用）：整個 workspace 共用，放在 Workspace Doc 的 `people`。
// 資料列的 person 欄位存人員 ID，所以改名會跟著變；刪掉的人員在欄位裡會被忽略。
// 人員可以連到 Relay 帳號（`account`）：指派給他時通知那個帳號，「我的任務」也靠它認出自己（v0.39）。
// Rust 端讀取在 crates/core/src/db/model.rs 的 read_people。
import * as Y from 'yjs'
import { newId } from './ids'

export interface Person {
  id: string
  name: string
  color: string
  /** 連到的 Relay 帳號 ID（沒連是空字串）。 */
  account: string
}

export const peopleMap = (doc: Y.Doc) => doc.getMap('people') as Y.Map<Y.Map<unknown>>

/** 依名稱排序（跟 Rust 一樣，名稱是空的不列出）。 */
export function readPeople(doc: Y.Doc): Person[] {
  const out: Person[] = []
  peopleMap(doc).forEach((m, id) => {
    if (!(m instanceof Y.Map)) return
    const name = String(m.get('name') ?? '')
    if (name.trim()) out.push({ id, name, color: String(m.get('color') ?? ''), account: String(m.get('account') ?? '') })
  })
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1))
}

/** 新增人員；已經有同名的（不分大小寫）就回傳那個人的 ID。 */
export function addPerson(doc: Y.Doc, name: string, color = ''): string {
  const n = name.trim()
  if (!n) throw new Error('名稱不能是空的')
  const same = readPeople(doc).find((p) => p.name.trim().toLocaleLowerCase() === n.toLocaleLowerCase())
  if (same) return same.id
  const id = newId()
  doc.transact(() => {
    const m = new Y.Map<unknown>()
    peopleMap(doc).set(id, m)
    m.set('name', n)
    if (color) m.set('color', color)
  })
  return id
}

export function renamePerson(doc: Y.Doc, id: string, name: string) {
  if (name.trim()) peopleMap(doc).get(id)?.set('name', name.trim())
}

export function deletePerson(doc: Y.Doc, id: string) {
  peopleMap(doc).delete(id)
}

/** 把人員連到 Relay 帳號（`account` 是空字串 = 取消連結）。 */
export function linkPerson(doc: Y.Doc, id: string, account: string) {
  const m = peopleMap(doc).get(id)
  if (!(m instanceof Y.Map)) return
  if (account) m.set('account', account)
  else m.delete('account')
}

/**
 * 工作區成員對應的人員（選人時從成員清單挑）：已經連到這個帳號的 → 同名、還沒連帳號的（順便連上）→ 新增一個。
 */
export function personForMember(doc: Y.Doc, member: { userId: string; name: string }): string {
  const people = readPeople(doc)
  const linked = people.find((p) => p.account === member.userId)
  if (linked) return linked.id
  const name = member.name.trim()
  const same = people.find((p) => !p.account && p.name.trim().toLocaleLowerCase() === name.toLocaleLowerCase())
  if (same) {
    linkPerson(doc, same.id, member.userId)
    return same.id
  }
  let id = ''
  doc.transact(() => {
    id = newId()
    const m = new Y.Map<unknown>()
    peopleMap(doc).set(id, m)
    m.set('name', name || member.userId)
    m.set('account', member.userId)
  })
  return id
}

/** 這些人員連到的帳號（去掉重複、沒連帳號的）。 */
export function accountsOf(ids: Iterable<string>, people: Person[]): string[] {
  const want = new Set(ids)
  return [...new Set(people.filter((p) => want.has(p.id) && p.account).map((p) => p.account))]
}

/** person 儲存格裡目前有效的人員 ID：去掉重複和已刪除的人員。 */
export function personIds(value: unknown, people: Person[]): string[] {
  const raw = Array.isArray(value) ? value : []
  return [...new Set(raw.filter((x): x is string => typeof x === 'string' && people.some((p) => p.id === x)))]
}

// ── file 欄位 ──

/** file 欄位裡的一個檔案：blob ID 加上原本的檔名、類型、大小。 */
export interface FileEntry {
  id: string
  name: string
  mime: string
  size: number
}

/** 單一檔案的大小上限（跟 Relay 的 MAX_BLOB 一樣；超過 4MB 的分段上傳）。 */
export const MAX_FILE_BYTES = 256 * 1024 * 1024

/** file 儲存格裡的檔案（格式不對、blob ID 不合法的跳過，跟 Rust 的 file_entries 一樣）。 */
export function fileEntries(value: unknown): FileEntry[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((v) => {
    if (!v || typeof v !== 'object') return []
    const o = v as Record<string, unknown>
    if (typeof o.id !== 'string' || !/^[0-9a-f]{64}$/.test(o.id)) return []
    return [{ id: o.id, name: String(o.name ?? ''), mime: String(o.mime ?? ''), size: Number(o.size ?? 0) || 0 }]
  })
}
