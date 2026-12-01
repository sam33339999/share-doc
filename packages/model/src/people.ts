// 人員清單（person 欄位用）：整個 workspace 共用，放在 Workspace Doc 的 `people`。
// 資料列的 person 欄位存人員 ID，所以改名會跟著變；刪掉的人員在欄位裡會被忽略。
// Rust 端讀取在 crates/core/src/db/model.rs 的 read_people。
import * as Y from 'yjs'
import { newId } from './ids'

export interface Person {
  id: string
  name: string
  color: string
}

export const peopleMap = (doc: Y.Doc) => doc.getMap('people') as Y.Map<Y.Map<unknown>>

/** 依名稱排序（跟 Rust 一樣，名稱是空的不列出）。 */
export function readPeople(doc: Y.Doc): Person[] {
  const out: Person[] = []
  peopleMap(doc).forEach((m, id) => {
    if (!(m instanceof Y.Map)) return
    const name = String(m.get('name') ?? '')
    if (name.trim()) out.push({ id, name, color: String(m.get('color') ?? '') })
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
