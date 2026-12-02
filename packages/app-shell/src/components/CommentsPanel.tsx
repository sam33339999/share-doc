// 留言面板：筆記頁的右邊、資料列正文的下面。列出討論串（依在正文裡的位置），可以回覆、解決、改、刪。
// 新增是從編輯器的選取工具列（或 Ctrl+Alt+M）開始，這裡顯示草稿讓你寫第一則。
// 留言裡打 `@` 可以提到工作區的成員；送出時寫一筆通知（被提到的人、這個討論串之前留過言的人），見 model/activity.ts。
import { useT } from '@share-doc/i18n'
import type { RelayMember } from '@share-doc/host-api'
import {
  addReply, addThread, deleteMessage, deleteThread, editMessage, findMentions, participantsOf, readThreads, recordComment, setResolved,
  type CommentAuthor, type CommentMessage, type CommentThread,
} from '@share-doc/model'
import { Button } from '@share-doc/ui-kit/components/button'
import { Textarea } from '@share-doc/ui-kit/components/textarea'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { Check, MessageSquare, MessageSquarePlus, Pencil, RotateCcw, Trash2, X } from 'lucide-react'
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type * as Y from 'yjs'
import { isMine, revealThread, useCommentAuthor, useCommentsUi, useThreads, useWorkspaceMembers } from '../comments'
import { useCommand } from '../commands'
import { useWorkspace } from '../workspace-context'
import { useReadOnly } from './SyncPanel'

/** 面板裡共用的東西：成員（`@` 用）、留言後寫通知。 */
interface PanelContext {
  members: RelayMember[]
  /** 新的討論串或回覆送出後呼叫。 */
  notify: (kind: 'comment' | 'reply', threadId: string, messageId: string, text: string, participants: string[]) => void
}
const Ctx = createContext<PanelContext>({ members: [], notify: () => {} })

/** 標題列的留言按鈕：沒解決的討論串數量，點了打開、關掉面板。 */
export function CommentsButton({ docId, doc }: { docId: string; doc: Y.Doc | null }) {
  const t = useT()
  const threads = useThreads(doc)
  const open = useCommentsUi((s) => !!s.open[docId])
  const setOpen = useCommentsUi((s) => s.setOpen)
  const count = threads.filter((x) => !x.resolved).length
  useCommand('comments', !open && (() => setOpen(docId, true)))
  return (
    <Button
      variant={open ? 'secondary' : 'ghost'}
      size="sm"
      className="h-7 gap-1 px-2 text-xs"
      onClick={() => setOpen(docId, !open)}
      aria-pressed={open}
      title={t('comments.title')}
      data-testid="comments-button"
    >
      <MessageSquare className="size-3.5" />
      {count > 0 ? <span data-testid="comments-count">{count}</span> : t('comments.title')}
    </Button>
  )
}

const time = (at: number) => new Date(at).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

/** Ctrl / ⌘ + Enter 送出，Esc 取消（不是組字中的時候）。 */
function composerKeys(submit: () => void, cancel?: () => void) {
  return (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      submit()
    } else if (e.key === 'Escape' && cancel) {
      e.preventDefault()
      e.stopPropagation()
      cancel()
    }
  }
}

/** 游標前面正在打的 `@名稱`（還沒打完）。 */
function mentionQuery(text: string, caret: number): { from: number; query: string } | null {
  const m = /(?:^|\s)@([^\s@]{0,30})$/.exec(text.slice(0, caret))
  return m ? { from: caret - m[1]!.length - 1, query: m[1]! } : null
}

function Composer({ placeholder, submitLabel, initial = '', autoFocus, onSubmit, onCancel, testId }: {
  placeholder: string
  submitLabel: string
  initial?: string
  autoFocus?: boolean
  onSubmit: (text: string) => void
  onCancel?: () => void
  testId: string
}) {
  const t = useT()
  const { members } = useContext(Ctx)
  const [text, setText] = useState(initial)
  const [caret, setCaret] = useState(initial.length)
  const [picked, setPicked] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const ref = useRef<HTMLTextAreaElement>(null)
  // 選了成員之後游標要放在插入的 `@名稱 ` 後面。在新的文字套用到 textarea 的同時設（layout effect），
  // 不能等下一幀：打字快的話下一個字已經打進去了，游標再被拉回來，字的順序就亂了
  const pendingCaret = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (pendingCaret.current === null) return
    ref.current?.setSelectionRange(pendingCaret.current, pendingCaret.current)
    pendingCaret.current = null
  }, [text])
  useEffect(() => {
    if (autoFocus) ref.current?.focus()
  }, [autoFocus])
  const submit = () => {
    if (!text.trim()) return
    onSubmit(text.trim())
    setText('')
  }
  // `@` 提到成員：游標前面是 `@…` 時列出名稱符合的成員
  const q = dismissed ? null : mentionQuery(text, caret)
  const options = q ? members.filter((m) => m.name.toLocaleLowerCase().includes(q.query.toLocaleLowerCase())).slice(0, 6) : []
  const pick = (m: RelayMember) => {
    if (!q) return
    const insert = `@${m.name} `
    const next = text.slice(0, q.from) + insert + text.slice(caret)
    const at = q.from + insert.length
    setText(next)
    setCaret(at)
    setPicked(0)
    pendingCaret.current = at
  }
  const keys = composerKeys(submit, onCancel)
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (options.length && !e.nativeEvent.isComposing) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        setPicked((i) => (i + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length)
        return
      }
      if ((e.key === 'Enter' && !e.ctrlKey && !e.metaKey) || e.key === 'Tab') {
        e.preventDefault()
        pick(options[Math.min(picked, options.length - 1)]!)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setDismissed(true)
        return
      }
    }
    keys(e)
  }
  return (
    <div className="relative flex flex-col gap-1.5" data-testid={testId}>
      <Textarea
        ref={ref}
        value={text}
        onChange={(e) => {
          setText(e.target.value)
          setCaret(e.target.selectionStart)
          setDismissed(false)
          setPicked(0)
        }}
        onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        className="min-h-14 resize-none text-sm"
        data-testid={`${testId}-input`}
      />
      {options.length > 0 && (
        <ul className="absolute top-full left-0 z-20 mt-1 w-56 overflow-hidden rounded-md border bg-popover py-1 text-sm text-popover-foreground shadow-md" role="listbox" data-testid="mention-options">
          {options.map((m, i) => (
            <li
              key={m.userId}
              role="option"
              aria-selected={i === picked}
              className={cn('cursor-pointer px-2 py-1', i === picked && 'bg-muted')}
              onMouseDown={(e) => {
                e.preventDefault()
                pick(m)
              }}
              data-testid="mention-option"
            >
              {m.name}
              <span className="ml-1 text-xs text-muted-foreground">{m.email}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="flex justify-end gap-1">
        {onCancel && (
          <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={onCancel} data-testid={`${testId}-cancel`}>
            {t('comments.cancel')}
          </Button>
        )}
        <Button size="sm" className="h-7 px-2 text-xs" disabled={!text.trim()} onClick={submit} data-testid={`${testId}-send`}>
          {submitLabel}
        </Button>
      </div>
    </div>
  )
}

/** 留言的文字：被提到的成員（`@名稱`）標出來。 */
function MentionText({ text }: { text: string }) {
  const { members } = useContext(Ctx)
  const names = members.map((m) => m.name).filter((n) => n.trim()).sort((a, b) => b.length - a.length)
  if (!names.length || !text.includes('@')) return <>{text}</>
  const out: ReactNode[] = []
  let rest = text
  let key = 0
  for (let i = rest.indexOf('@'); i !== -1; i = rest.indexOf('@')) {
    const name = names.find((n) => rest.slice(i + 1).toLocaleLowerCase().startsWith(n.toLocaleLowerCase()))
    if (!name) {
      out.push(rest.slice(0, i + 1))
      rest = rest.slice(i + 1)
      continue
    }
    out.push(rest.slice(0, i))
    out.push(
      <span key={key++} className="rounded bg-primary/10 px-0.5 font-medium text-primary" data-testid="comment-mention">
        {rest.slice(i, i + 1 + name.length)}
      </span>,
    )
    rest = rest.slice(i + 1 + name.length)
  }
  out.push(rest)
  return <>{out}</>
}

function Message({ m, doc, threadId, me, readOnly }: { m: CommentMessage; doc: Y.Doc; threadId: string; me: CommentAuthor; readOnly: boolean }) {
  const t = useT()
  const [editing, setEditing] = useState(false)
  const mine = !readOnly && isMine(m.author, me)
  return (
    <div className="group/msg flex flex-col gap-0.5" data-testid="comment-message" data-message-id={m.id}>
      <div className="flex items-baseline gap-2 text-xs">
        <span className="font-medium text-foreground">{m.author.name}</span>
        <span className="text-muted-foreground">
          {time(m.at)}
          {m.edited ? ` · ${t('comments.edited')}` : ''}
        </span>
        {mine && !editing && (
          // 一直看得到（淡淡的），滑鼠移上去才變明顯：只在 hover 時出現的按鈕會找不到
          <span className="ml-auto flex gap-0.5 opacity-40 transition-opacity group-hover/msg:opacity-100 group-focus-within/msg:opacity-100">
            <button className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground" title={t('comments.edit')} aria-label={t('comments.edit')} onClick={() => setEditing(true)} data-testid="comment-edit">
              <Pencil className="size-3" />
            </button>
            <button className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-destructive" title={t('comments.delete')} aria-label={t('comments.delete')} onClick={() => deleteMessage(doc, threadId, m.id)} data-testid="comment-delete">
              <Trash2 className="size-3" />
            </button>
          </span>
        )}
      </div>
      {editing ? (
        <Composer
          initial={m.text}
          autoFocus
          placeholder=""
          submitLabel={t('comments.save')}
          onSubmit={(text) => {
            editMessage(doc, threadId, m.id, text)
            setEditing(false)
          }}
          onCancel={() => setEditing(false)}
          testId="comment-editor"
        />
      ) : (
        <p className="text-sm whitespace-pre-wrap break-words" data-testid="comment-text">
          <MentionText text={m.text} />
        </p>
      )}
    </div>
  )
}

function Thread({ thread, doc, docId, text, me, readOnly }: { thread: CommentThread; doc: Y.Doc; docId: string; text: Y.Text; me: CommentAuthor; readOnly: boolean }) {
  const t = useT()
  const focused = useCommentsUi((s) => s.focus?.docId === docId && s.focus.threadId === thread.id)
  const focusThread = useCommentsUi((s) => s.focusThread)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (focused) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [focused])
  const first = thread.messages[0]
  const canDelete = !readOnly && !!first && isMine(first.author, me)
  const { notify } = useContext(Ctx)
  return (
    <div
      ref={ref}
      className={cn(
        'flex flex-col gap-2 rounded-lg border p-3 transition-colors',
        focused ? 'border-yellow-500/70 bg-yellow-500/5' : 'hover:border-foreground/20',
        thread.resolved && 'opacity-70',
      )}
      data-testid="comment-thread"
      data-thread-id={thread.id}
      data-resolved={thread.resolved ? 'true' : undefined}
      data-focused={focused || undefined}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('button, textarea')) return
        focusThread(docId, thread.id)
        if (thread.range) revealThread(docId, thread.range, text.toString())
      }}
    >
      <div className="flex items-start gap-2">
        <blockquote
          className={cn('min-w-0 flex-1 truncate border-l-2 border-yellow-500/70 pl-2 text-xs text-muted-foreground', !thread.range && 'line-through')}
          title={thread.quote}
          data-testid="comment-quote"
        >
          {thread.quote || '—'}
        </blockquote>
        {!readOnly && (
          <div className="flex shrink-0 gap-0.5">
            {thread.resolved ? (
              <button className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground" title={t('comments.reopen')} aria-label={t('comments.reopen')} onClick={() => setResolved(doc, thread.id, null)} data-testid="comment-reopen">
                <RotateCcw className="size-3.5" />
              </button>
            ) : (
              <button className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground" title={t('comments.resolve')} aria-label={t('comments.resolve')} onClick={() => setResolved(doc, thread.id, me)} data-testid="comment-resolve">
                <Check className="size-3.5" />
              </button>
            )}
            {canDelete && (
              <button className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-destructive" title={t('comments.deleteThread')} aria-label={t('comments.deleteThread')} onClick={() => deleteThread(doc, thread.id)} data-testid="comment-delete-thread">
                <X className="size-3.5" />
              </button>
            )}
          </div>
        )}
      </div>
      {!thread.range && <p className="text-xs text-muted-foreground" data-testid="comment-orphaned">{t('comments.orphaned')}</p>}
      {thread.resolved && (
        <p className="text-xs text-muted-foreground" data-testid="comment-resolved-by">
          {t('comments.resolvedBy', { name: thread.resolved.by.name })}
        </p>
      )}
      {thread.messages.map((m) => (
        <Message key={m.id} m={m} doc={doc} threadId={thread.id} me={me} readOnly={readOnly} />
      ))}
      {!readOnly && !thread.resolved && (
        <Composer
          placeholder={t('comments.replyPlaceholder')}
          submitLabel={t('comments.reply')}
          onSubmit={(text) => {
            const participants = participantsOf(thread.messages)
            const id = addReply(doc, thread.id, { author: me, text })
            if (id) notify('reply', thread.id, id, text, participants)
          }}
          testId="comment-reply"
        />
      )}
    </div>
  )
}

/** 草稿：選取文字後按了「留言」。 */
function Draft({ doc, docId, me }: { doc: Y.Doc; docId: string; me: CommentAuthor }) {
  const t = useT()
  const draft = useCommentsUi((s) => (s.draft?.docId === docId ? s.draft : null))
  const clearDraft = useCommentsUi((s) => s.clearDraft)
  const focusThread = useCommentsUi((s) => s.focusThread)
  const { notify } = useContext(Ctx)
  if (!draft) return null
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-yellow-500/70 p-3" data-testid="comment-draft">
      <blockquote className="truncate border-l-2 border-yellow-500/70 pl-2 text-xs text-muted-foreground" title={draft.quote}>
        {draft.quote}
      </blockquote>
      <Composer
        key={`${draft.from}:${draft.to}`}
        autoFocus
        placeholder={t('comments.placeholder')}
        submitLabel={t('comments.send')}
        onSubmit={(text) => {
          const id = addThread(doc, { from: draft.from, to: draft.to, author: me, text })
          const messageId = readThreads(doc).find((x) => x.id === id)?.messages[0]?.id
          if (messageId) notify('comment', id, messageId, text, [])
          clearDraft()
          focusThread(docId, id)
        }}
        onCancel={clearDraft}
        testId="comment-new"
      />
    </div>
  )
}

/**
 * 留言面板。`readOnly`：只能檢視的人看得到，不能留言。`title` 是頁面的標題（資料列是「資料庫/列」，通知裡顯示），
 * `dbId`：資料列所在的資料庫（點通知時打開它）。
 */
export function CommentsPanel({ docId, doc, readOnly, title, dbId, className, onClose }: {
  docId: string
  doc: Y.Doc
  readOnly: boolean
  title: string
  dbId?: string
  className?: string
  onClose?: () => void
}) {
  const t = useT()
  const threads = useThreads(doc)
  const me = useCommentAuthor()
  const members = useWorkspaceMembers()
  const { doc: workspace } = useWorkspace()
  // 訪客、只能檢視的成員寫不進 Workspace Doc（會被 Relay 拒絕）：不寫通知
  const workspaceReadOnly = useReadOnly()
  const notify: PanelContext['notify'] = (kind, threadId, messageId, text, participants) => {
    if (workspaceReadOnly || !me.id) return
    const mentions = findMentions(text, members).map((m) => m.userId)
    recordComment(workspace, { kind, docId, dbId, page: title, threadId, messageId, author: me, text, mentions, participants })
  }
  const [showResolved, setShowResolved] = useState(false)
  const open = threads.filter((x) => !x.resolved)
  const resolved = threads.filter((x) => x.resolved)
  const text = doc.getText('body')
  return (
    <Ctx.Provider value={{ members, notify }}>
    <aside className={cn('flex flex-col gap-3', className)} data-region="comments" data-testid="comments-panel" aria-label={t('comments.title')}>
      <div className="flex items-center gap-2">
        <MessageSquare className="size-4 text-muted-foreground" />
        <h2 className="flex-1 text-sm font-medium">{t('comments.title')}</h2>
        {onClose && (
          <button className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground" title={t('comments.close')} aria-label={t('comments.close')} onClick={onClose} data-testid="comments-close">
            <X className="size-4" />
          </button>
        )}
      </div>
      {!readOnly && <Draft doc={doc} docId={docId} me={me} />}
      {open.map((th) => (
        <Thread key={th.id} thread={th} doc={doc} docId={docId} text={text} me={me} readOnly={readOnly} />
      ))}
      {open.length === 0 && (
        <p className="flex items-start gap-2 text-xs text-muted-foreground" data-testid="comments-empty">
          <MessageSquarePlus className="mt-0.5 size-3.5 shrink-0" />
          {readOnly ? t('comments.emptyReadOnly') : t('comments.empty')}
        </p>
      )}
      {resolved.length > 0 && (
        <button className="self-start text-xs text-muted-foreground hover:text-foreground" onClick={() => setShowResolved(!showResolved)} data-testid="comments-show-resolved">
          {showResolved ? t('comments.hideResolved') : t('comments.showResolved', { count: resolved.length })}
        </button>
      )}
      {showResolved && resolved.map((th) => <Thread key={th.id} thread={th} doc={doc} docId={docId} text={text} me={me} readOnly={readOnly} />)}
    </aside>
    </Ctx.Provider>
  )
}
