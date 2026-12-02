// 我的任務在 UI 端的部分：「我」是誰、指派給我的資料列、正文的待辦、日期提醒，以及人員欄位加了人時寫通知。
// 規則在 packages/model/src/tasks.ts，設計見 docs/architecture.md 4.6。
import type { OpenTask } from '@share-doc/host-api'
import {
  accountsOf, assignedRows, dueReminders, isInTrash, linkPerson, peopleMap, readPeople, readProps, recordAssignment, rowLinkPath, rowsMap,
  TITLE_PROP, todayKey, watchAssignments, type ActivityEntry, type AssignedRow, type Person,
} from '@share-doc/model'
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import type * as Y from 'yjs'
import { create } from 'zustand'
import { useCommentAuthor } from './comments'
import { useReadOnly } from './components/SyncPanel'
import { useHost } from './host-context'
import { useRelayAccount } from './presence'
import { useWorkspace } from './workspace-context'

/** 「我的任務」頁在網址裡的頁面 ID（不是檔案樹的節點；`:` 不會出現在節點 ID 裡）。 */
export const TASKS_PAGE = ':tasks'

/** 人員清單（改名、新增、連帳號時更新）。 */
export function usePeopleList(ws: Y.Doc): Person[] {
  const [people, setPeople] = useState(() => readPeople(ws))
  useEffect(() => {
    const m = peopleMap(ws)
    const update = () => setPeople(readPeople(ws))
    update()
    m.observeDeep(update)
    return () => m.unobserveDeep(update)
  }, [ws])
  return people
}

// 沒有帳號（或只能檢視、寫不進 Workspace Doc）時，「我是哪個人員」記在這台裝置
const localKey = (ws: string) => `sd:me:${ws}`
const useLocalMe = create<{ byWs: Record<string, string>; set: (ws: string, person: string | null) => void }>((set) => ({
  byWs: {},
  set: (ws, person) => {
    if (person) localStorage.setItem(localKey(ws), person)
    else localStorage.removeItem(localKey(ws))
    set((s) => ({ byWs: { ...s.byWs, [ws]: person ?? '' } }))
  },
}))
const readLocal = (ws: string) => (typeof localStorage === 'undefined' ? '' : localStorage.getItem(localKey(ws)) ?? '')

export interface Me {
  /** 通知用的 ID：Relay 帳號；沒有帳號時是這台裝置選的人員（`person:<id>`）；都沒有是空字串。 */
  userId: string
  /** 代表我的人員：連到我帳號的，加上這台裝置選的。 */
  personIds: Set<string>
  /** 我的名字（待辦裡 `@` 到這些就算我的）。 */
  names: string[]
  people: Person[]
  /** 「我是」選的人員（顯示用）。 */
  chosen: string
  /** 選「我是哪個人員」：有帳號、能寫就把人員連到帳號（其他裝置、別人指派時都認得），不然只記在這台裝置。 */
  choose: (person: string | null) => void
}

export function useMe(): Me {
  const { doc: ws, info } = useWorkspace()
  const account = useRelayAccount()
  const readOnly = useReadOnly()
  const people = usePeopleList(ws)
  const local = useLocalMe((s) => s.byWs[info.id]) ?? readLocal(info.id)
  const setLocal = useLocalMe((s) => s.set)
  return useMemo(() => {
    const linked = account ? people.filter((p) => p.account === account.id) : []
    const localPerson = people.find((p) => p.id === local)
    const mine = [...linked, ...(localPerson && !linked.includes(localPerson) ? [localPerson] : [])]
    const canLink = !!account && !readOnly
    return {
      userId: account?.id ?? (localPerson ? `person:${localPerson.id}` : ''),
      personIds: new Set(mine.map((p) => p.id)),
      names: [...new Set([...mine.map((p) => p.name), account?.name ?? ''].filter((n) => n.trim()))],
      people,
      chosen: (canLink ? linked[0]?.id : undefined) ?? localPerson?.id ?? linked[0]?.id ?? '',
      choose: (person) => {
        if (canLink) {
          ws.transact(() => {
            for (const p of linked) if (p.id !== person) linkPerson(ws, p.id, '')
            if (person) linkPerson(ws, person, account.id)
          })
          setLocal(info.id, null)
        } else setLocal(info.id, person)
      },
    }
  }, [account, readOnly, people, local, ws, info.id, setLocal])
}

export type MyRow = AssignedRow & { dbTitle: string }

/** 指派給這些人員的資料列（所有不在垃圾桶的資料庫），資料庫有修改就重算。`docs` 是資料庫的 Doc（打勾用）。 */
export function useAssignedRows(mine: Set<string>): { rows: MyRow[]; docs: Map<string, Y.Doc> } {
  const { registry } = useHost()
  const { tree } = useWorkspace()
  const enabled = mine.size > 0
  const dbIds = useMemo(
    () => (enabled ? [...tree.values()].filter((n) => n.kind === 'database' && !isInTrash(tree, n.id)).map((n) => n.id).sort() : []),
    [tree, enabled],
  )
  const key = dbIds.join(',')
  const [docs, setDocs] = useState<Map<string, Y.Doc>>(new Map())
  const [version, bump] = useReducer((x: number) => x + 1, 0)
  useEffect(() => {
    const list = key ? key.split(',') : []
    let alive = true
    const cleanups: (() => void)[] = []
    void Promise.all(list.map((id) => registry.acquire(id))).then((loaded) => {
      if (!alive) return
      const m = new Map<string, Y.Doc>()
      loaded.forEach((d, i) => {
        m.set(list[i]!, d)
        d.on('update', bump)
        cleanups.push(() => d.off('update', bump))
      })
      setDocs(m)
    })
    return () => {
      alive = false
      cleanups.forEach((c) => c())
      list.forEach((id) => registry.release(id))
    }
  }, [key, registry])
  const mineKey = [...mine].sort().join(',')
  const rows = useMemo(() => {
    const want = new Set(mineKey ? mineKey.split(',') : [])
    return [...docs].flatMap(([id, doc]) => {
      const dbTitle = tree.get(id)?.title ?? ''
      return assignedRows(doc, id, want).map((r) => ({ ...r, dbTitle }))
    })
  }, [docs, version, mineKey, tree]) // version：資料庫的內容改了
  return { rows, docs }
}

/** 今天（本地時區），過了午夜會換。 */
export function useToday(): string {
  const [today, setToday] = useState(() => todayKey())
  useEffect(() => {
    const timer = setInterval(() => setToday(todayKey()), 60_000)
    return () => clearInterval(timer)
  }, [])
  return today
}

/** 日期提醒（給通知收件匣）。 */
export function useDueReminders(me: Me): ActivityEntry[] {
  const { rows } = useAssignedRows(me.personIds)
  const today = useToday()
  return useMemo(() => dueReminders(rows, me.userId, today), [rows, me.userId, today])
}

/** 所有正文裡沒完成的待辦（Rust 端的索引）。打開、回到視窗、呼叫 refresh 時重新查。 */
export function useOpenTasks(): { tasks: OpenTask[] | null; refresh: () => void } {
  const { host, registry } = useHost()
  const [tasks, setTasks] = useState<OpenTask[] | null>(null)
  const seq = useRef(0)
  const refresh = useCallback(() => {
    const my = ++seq.current
    void (async () => {
      await registry.flush()
      const list = await host.openTasks()
      if (my === seq.current) setTasks(list)
    })().catch(() => {})
  }, [host, registry])
  useEffect(() => {
    refresh()
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [refresh])
  return { tasks, refresh }
}

/**
 * 資料庫頁：人員欄位加了人（這台裝置改的），通知連到帳號的那些人（不含自己）。
 * 沒有帳號、只能檢視（寫不進 Workspace Doc）時不寫。
 */
export function useAssignmentNotifications(dbId: string, doc: Y.Doc | null) {
  const { doc: ws, tree } = useWorkspace()
  const author = useCommentAuthor()
  const readOnly = useReadOnly()
  const dbTitle = useRef('')
  dbTitle.current = tree.get(dbId)?.title ?? ''
  useEffect(() => {
    if (!doc || readOnly || !author.id) return
    return watchAssignments(doc, (list) => {
      const people = readPeople(ws)
      const props = readProps(doc)
      ws.transact(() => {
        for (const a of list) {
          const row = rowsMap(doc).get(a.rowId)
          recordAssignment(ws, {
            docId: a.rowId,
            dbId,
            page: rowLinkPath(dbTitle.current, String(row?.get(TITLE_PROP) ?? '')),
            prop: props.find((p) => p.id === a.propId)?.name ?? '',
            author,
            to: accountsOf(a.added, people),
          })
        }
      })
    })
  }, [doc, dbId, ws, author, readOnly])
}
