// 留言在 UI 端的共用部分：面板開關、草稿、正在看哪個討論串；讀討論串；把範圍送進編輯器、預覽。
// 資料怎麼存見 packages/model/src/comments.ts，設計見 docs/architecture.md 4.5。
import { setActiveComment, setCommentRanges } from '@share-doc/editor'
import { readThreads, type CommentAuthor, type CommentThread } from '@share-doc/model'
import type { RelayMember } from '@share-doc/host-api'
import { EditorView } from '@codemirror/view'
import { useEffect, useMemo, useState } from 'react'
import type * as Y from 'yjs'
import { create } from 'zustand'
import { useHost } from './host-context'
import { usePresenceName, useRelayAccount } from './presence'

/** 選取文字後按了「留言」、還沒送出的留言。 */
export interface CommentDraft {
  docId: string
  from: number
  to: number
  quote: string
}

interface CommentsUi {
  /** 哪些頁面的留言面板打開著（記在這台裝置）。 */
  open: Record<string, boolean>
  draft: CommentDraft | null
  /** 正在看的討論串（編輯器裡標得比較深、面板捲到那裡）。 */
  focus: { docId: string; threadId: string } | null
  setOpen: (docId: string, open: boolean) => void
  startDraft: (draft: CommentDraft) => void
  clearDraft: () => void
  focusThread: (docId: string, threadId: string | null) => void
}

const OPEN_KEY = 'sd:comments-open'
const loadOpen = (): Record<string, boolean> => {
  try {
    return JSON.parse(localStorage.getItem(OPEN_KEY) ?? '{}') as Record<string, boolean>
  } catch {
    return {}
  }
}

export const useCommentsUi = create<CommentsUi>((set, get) => ({
  open: typeof localStorage === 'undefined' ? {} : loadOpen(),
  draft: null,
  focus: null,
  setOpen: (docId, open) => {
    const next = { ...get().open }
    if (open) next[docId] = true
    else delete next[docId]
    localStorage.setItem(OPEN_KEY, JSON.stringify(next))
    set({ open: next })
  },
  startDraft: (draft) => {
    get().setOpen(draft.docId, true)
    set({ draft, focus: null })
  },
  clearDraft: () => set({ draft: null }),
  focusThread: (docId, threadId) => {
    if (threadId) get().setOpen(docId, true)
    set({ focus: threadId ? { docId, threadId } : null })
  },
}))

/** 編輯器所在的頁面（筆記頁、資料列的正文外層有 data-doc-id）。 */
export const docIdOf = (view: EditorView) => view.dom.parentElement?.closest<HTMLElement>('[data-doc-id]')?.dataset.docId ?? null

/** 從選取工具列、快捷鍵開始留言。 */
export function startCommentFromView(view: EditorView, from: number, to: number) {
  const docId = docIdOf(view)
  if (!docId || from === to) return false
  useCommentsUi.getState().startDraft({ docId, from, to, quote: view.state.sliceDoc(from, to) })
  return true
}

/** 某份文件的討論串，留言或正文改了就重讀。 */
export function useThreads(doc: Y.Doc | null): CommentThread[] {
  const [threads, setThreads] = useState<CommentThread[]>(() => (doc ? readThreads(doc) : []))
  useEffect(() => {
    if (!doc) return setThreads([])
    const update = () => setThreads(readThreads(doc))
    update()
    // 範圍是相對位置，正文改了才知道新的位置
    doc.on('update', update)
    return () => doc.off('update', update)
  }, [doc])
  return threads
}

/** 自己：Relay 帳號的 ID（沒有是空字串）和顯示名稱。 */
export function useCommentAuthor(): CommentAuthor {
  const account = useRelayAccount()
  const name = usePresenceName()
  return useMemo(() => ({ id: account?.id ?? '', name }), [account?.id, name])
}

/** 工作區的成員（`@` 提到誰用）。沒有同步到 Relay、拿不到時是空的；同步狀態改變時重新拿。 */
export function useWorkspaceMembers(): RelayMember[] {
  const { host } = useHost()
  const [members, setMembers] = useState<RelayMember[]>([])
  useEffect(() => {
    let seq = 0
    return host.onSyncStatus((s) => {
      if (s.state !== 'online') return
      const mine = ++seq
      void (async () => {
        const c = await host.getSyncConfig()
        if (!c) return
        const r = await host.relayCall<RelayMember[]>(c.url, 'GET', `/api/rooms/${encodeURIComponent(c.room)}/members`)
        if (mine === seq && r.ok) setMembers((prev) => (JSON.stringify(prev) === JSON.stringify(r.data) ? prev : r.data))
      })().catch(() => {})
    })
  }, [host])
  return members
}

/** 這則留言是不是自己寫的（有帳號比 ID，沒有帳號比名稱）。 */
export const isMine = (author: CommentAuthor, me: CommentAuthor) => (author.id || me.id ? author.id === me.id : author.name === me.name)

/** 編輯器：把沒解決的討論串的範圍送進去，正在看的那個標深一點。 */
export function useCommentSync(view: EditorView | null, docId: string, text: Y.Text) {
  const threads = useThreads(text.doc)
  const focus = useCommentsUi((s) => (s.focus?.docId === docId ? s.focus.threadId : null))
  const key = threads
    .filter((t) => !t.resolved && t.range)
    .map((t) => `${t.id}:${t.range!.from}:${t.range!.to}`)
    .join('|')
  useEffect(() => {
    if (!view) return
    const ranges = key ? key.split('|').map((s) => {
      const [id, from, to] = s.split(':')
      return { id: id!, from: Number(from), to: Number(to) }
    }) : []
    view.dispatch({ effects: [setCommentRanges.of(ranges), setActiveComment.of(focus)] })
  }, [view, key, focus])
}

/** 預覽：沒解決的討論串開頭所在的行（從 0 起算）。 */
export function useCommentLines(text: Y.Text, value: string): number[] {
  const threads = useThreads(text.doc)
  return useMemo(() => {
    const lines: number[] = []
    for (const t of threads) {
      if (t.resolved || !t.range) continue
      let n = 0
      for (let i = value.indexOf('\n'); i !== -1 && i < t.range.from; i = value.indexOf('\n', i + 1)) n++
      lines.push(n)
    }
    return lines
  }, [threads, value])
}

/** 在畫面上找到這一頁的編輯器，選取那個討論串的範圍並捲過去；只有預覽時捲到那個區塊。 */
export function revealThread(docId: string, range: { from: number; to: number }, text: string) {
  const root = document.querySelector<HTMLElement>(`[data-doc-id="${CSS.escape(docId)}"]`)
  if (!root) return
  const content = root.querySelector<HTMLElement>('[data-editor-display] .cm-content')
  const view = content ? EditorView.findFromDOM(content) : null
  if (view) {
    const to = Math.min(range.to, view.state.doc.length)
    view.dispatch({ selection: { anchor: Math.min(range.from, to), head: to }, effects: EditorView.scrollIntoView(range.from, { y: 'center' }) })
    return
  }
  let line = 0
  for (let i = text.indexOf('\n'); i !== -1 && i < range.from; i = text.indexOf('\n', i + 1)) line++
  const blocks = [...root.querySelectorAll<HTMLElement>('[data-testid="markdown-preview"] > [data-line]')]
  const hit = blocks.filter((b) => Number(b.dataset.line) <= line).at(-1)
  hit?.scrollIntoView({ block: 'center' })
}
