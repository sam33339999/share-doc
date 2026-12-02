// 留言面板：筆記頁的右邊、資料列正文的下面。列出討論串（依在正文裡的位置），可以回覆、解決、改、刪。
// 新增是從編輯器的選取工具列（或 Ctrl+Alt+M）開始，這裡顯示草稿讓你寫第一則。
import { useT } from '@share-doc/i18n'
import {
  addReply, addThread, deleteMessage, deleteThread, editMessage, setResolved, type CommentAuthor, type CommentMessage, type CommentThread,
} from '@share-doc/model'
import { Button } from '@share-doc/ui-kit/components/button'
import { Textarea } from '@share-doc/ui-kit/components/textarea'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { Check, MessageSquare, MessageSquarePlus, Pencil, RotateCcw, Trash2, X } from 'lucide-react'
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import type * as Y from 'yjs'
import { isMine, revealThread, useCommentAuthor, useCommentsUi, useThreads } from '../comments'

/** 標題列的留言按鈕：沒解決的討論串數量，點了打開、關掉面板。 */
export function CommentsButton({ docId, doc }: { docId: string; doc: Y.Doc | null }) {
  const t = useT()
  const threads = useThreads(doc)
  const open = useCommentsUi((s) => !!s.open[docId])
  const setOpen = useCommentsUi((s) => s.setOpen)
  const count = threads.filter((x) => !x.resolved).length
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
  const [text, setText] = useState(initial)
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (autoFocus) ref.current?.focus()
  }, [autoFocus])
  const submit = () => {
    if (!text.trim()) return
    onSubmit(text.trim())
    setText('')
  }
  return (
    <div className="flex flex-col gap-1.5" data-testid={testId}>
      <Textarea
        ref={ref}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={composerKeys(submit, onCancel)}
        placeholder={placeholder}
        className="min-h-14 resize-none text-sm"
        data-testid={`${testId}-input`}
      />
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
        <p className="text-sm whitespace-pre-wrap break-words" data-testid="comment-text">{m.text}</p>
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
        <Composer placeholder={t('comments.replyPlaceholder')} submitLabel={t('comments.reply')} onSubmit={(text) => addReply(doc, thread.id, { author: me, text })} testId="comment-reply" />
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
          clearDraft()
          focusThread(docId, id)
        }}
        onCancel={clearDraft}
        testId="comment-new"
      />
    </div>
  )
}

/** 留言面板。`readOnly`：只能檢視的人看得到，不能留言。 */
export function CommentsPanel({ docId, doc, readOnly, className, onClose }: {
  docId: string
  doc: Y.Doc
  readOnly: boolean
  className?: string
  onClose?: () => void
}) {
  const t = useT()
  const threads = useThreads(doc)
  const me = useCommentAuthor()
  const [showResolved, setShowResolved] = useState(false)
  const open = threads.filter((x) => !x.resolved)
  const resolved = threads.filter((x) => x.resolved)
  const text = doc.getText('body')
  return (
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
  )
}
