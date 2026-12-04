// AI 對話的畫面：側邊面板（AiPanel，跟著目前打開的頁面）和懸浮視窗（AiQuick，快速切換再按一次）共用同一個對話元件。
// 回答是串流的（Host 的 aiStream）；對話的狀態在 ai/chat.ts。
import { MarkdownPreview } from '@share-doc/editor'
import { useT } from '@share-doc/i18n'
import { Button } from '@share-doc/ui-kit/components/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@share-doc/ui-kit/components/dialog'
import { Textarea } from '@share-doc/ui-kit/components/textarea'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { ArrowUp, Check, Copy, CornerDownLeft, PanelRight, Sparkles, Square, SquarePen, X } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { clearChat, pageThread, QUICK_THREAD, sendChat, stopChat, useAiChat, type ChatTurn } from '../ai/chat'
import { gatherPageContext, systemPrompt, type PageContext } from '../ai/context'
import { connectionState, useAiConnection } from '../ai/hooks'
import { defaultGenerative, useAiSettings } from '../ai/settings'
import { editorTarget, runCommand, useCommand } from '../commands'
import { useHost } from '../host-context'
import { matchShortcut, shortcutText } from '../shortcuts'
import { useNav } from '../stores'
import { TASKS_PAGE } from '../tasks'
import { useWorkspace } from '../workspace-context'
import { kindIcon } from './TreeView'

const EMPTY: ChatTurn[] = []

/** 生成模型能不能用：`loading` 還沒讀到、`setup` 還沒設定好（沒儲存連線、換了位址、沒填模型）、`ready`。 */
function useGenerativeReady() {
  const conn = useAiSettings((s) => defaultGenerative(s))
  const { conn: saved } = useAiConnection('generative')
  const state = saved === undefined ? 'loading' : connectionState(saved, conn.baseUrl) === 'ready' && conn.model.trim() ? 'ready' : 'setup'
  return { state, conn } as const
}

/** 把回答插到最後一個有焦點的編輯器（游標的位置；選取了文字就取代）。 */
function insertIntoEditor(text: string): boolean {
  const target = editorTarget()
  if (!target) return false
  const { view, atEnd } = target
  const range = atEnd ? { from: view.state.doc.length, to: view.state.doc.length } : view.state.selection.main
  const insert = atEnd && view.state.doc.length > 0 ? `\n\n${text}` : text
  view.dispatch({ changes: { from: range.from, to: range.to, insert }, selection: { anchor: range.from + insert.length }, scrollIntoView: true, userEvent: 'input.paste' })
  view.focus()
  return true
}

function Turn({ turn }: { turn: ChatTurn }) {
  const t = useT()
  const [copied, setCopied] = useState(false)
  if (turn.role === 'user') {
    return (
      <div className="flex justify-end" data-testid="ai-turn" data-role="user">
        <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-primary/10 px-3 py-1.5 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{turn.content}</div>
      </div>
    )
  }
  const streaming = turn.status === 'streaming'
  return (
    <div className="group/turn min-w-0" data-testid="ai-turn" data-role="assistant" data-status={turn.status}>
      {turn.content ? (
        <MarkdownPreview embedded text={turn.content} className="sd-ai-answer" />
      ) : (
        streaming && <div className="text-sm text-muted-foreground" data-testid="ai-thinking">{t('ai.chat.thinking')}</div>
      )}
      {streaming && turn.content && <span className="inline-block h-3.5 w-1.5 animate-pulse rounded-sm bg-foreground/50 align-middle" aria-hidden />}
      {turn.status === 'stopped' && <div className="mt-1 text-xs text-muted-foreground">{t('ai.chat.stopped')}</div>}
      {turn.stop === 'length' && <div className="mt-1 text-xs text-amber-600 dark:text-amber-400" data-testid="ai-truncated">{t('ai.chat.cutOff')}</div>}
      {turn.stop === 'refusal' && <div className="mt-1 text-xs text-amber-600 dark:text-amber-400">{t('ai.chat.refused')}</div>}
      {turn.status === 'error' && (
        <div role="alert" className="mt-1 rounded-md bg-destructive/10 px-2 py-1.5 text-xs text-destructive [overflow-wrap:anywhere]" data-testid="ai-error">
          {turn.error}
        </div>
      )}
      {!streaming && turn.content && (
        <div className="mt-1 flex gap-1 opacity-0 transition-opacity group-hover/turn:opacity-100 focus-within:opacity-100">
          <Button
            variant="ghost"
            size="sm"
            className="h-6 gap-1 px-1.5 text-xs text-muted-foreground"
            data-testid="ai-copy"
            onClick={() =>
              void navigator.clipboard.writeText(turn.content).then(() => {
                setCopied(true)
                setTimeout(() => setCopied(false), 1500)
              })
            }
          >
            {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
            {t('ai.chat.copy')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-6 gap-1 px-1.5 text-xs text-muted-foreground"
            data-testid="ai-insert"
            onClick={() => {
              if (!insertIntoEditor(turn.content)) toast.error(t('ai.chat.noEditor'))
            }}
          >
            <CornerDownLeft className="size-3" />
            {t('ai.chat.insert')}
          </Button>
        </div>
      )}
    </div>
  )
}

interface ConversationProps {
  threadKey: string
  /** 送出時要附上的頁面（讀最新的內容）；回傳 null 就不附。 */
  getPage?: () => Promise<PageContext | null>
  placeholder: string
  /** 還沒有對話時顯示的說明。 */
  empty: string
  /** 打開時預先填入的字。 */
  seed?: string | null
  autoFocus?: boolean
  className?: string
}

/** 對話：訊息列表＋輸入框。Enter 送出、Shift+Enter 換行、回答中按 Esc 或停止鍵停下來。 */
function Conversation({ threadKey, getPage, placeholder, empty, seed, autoFocus, className }: ConversationProps) {
  const t = useT()
  const { host } = useHost()
  const turns = useAiChat((s) => s.threads[threadKey] ?? EMPTY)
  const busy = useAiChat((s) => !!s.busy[threadKey])
  const { state, conn } = useGenerativeReady()
  const [draft, setDraft] = useState(seed ?? '')
  const [truncated, setTruncated] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const list = useRef<HTMLDivElement>(null)
  /** 使用者往上捲去看前面的內容時，新的字進來不要把畫面拉回最下面。 */
  const stick = useRef(true)

  useEffect(() => {
    if (seed) setDraft(seed)
  }, [seed])
  useEffect(() => setTruncated(false), [threadKey])
  useEffect(() => {
    if (autoFocus && state === 'ready') input.current?.focus()
  }, [autoFocus, state, threadKey])

  useLayoutEffect(() => {
    const el = list.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [turns])

  const send = useCallback(() => {
    const text = draft.trim()
    if (!text || busy || state !== 'ready') return
    setDraft('')
    stick.current = true
    void sendChat(threadKey, text, {
      host,
      target: conn,
      system: async () => {
        const page = (await getPage?.()) ?? null
        setTruncated(!!page?.truncated)
        return systemPrompt(page)
      },
    })
  }, [draft, busy, state, threadKey, host, conn, getPage])

  if (state === 'setup') {
    return (
      <div className={cn('flex flex-col items-start gap-3 p-4 text-sm', className)} data-testid="ai-setup">
        <p className="text-muted-foreground">{t('ai.chat.setup')}</p>
        <Button size="sm" onClick={() => runCommand('aiSettings')} data-testid="ai-open-settings">
          {t('ai.chat.openSettings')}
        </Button>
      </div>
    )
  }

  return (
    <div className={cn('flex min-h-0 flex-col', className)}>
      <div
        ref={list}
        className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3"
        data-testid="ai-messages"
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
        }}
      >
        {turns.length === 0 && <p className="text-sm text-muted-foreground">{empty}</p>}
        {turns.map((turn) => (
          <Turn key={turn.id} turn={turn} />
        ))}
      </div>
      {truncated && (
        <div className="border-t bg-amber-500/10 px-4 py-1.5 text-xs text-amber-700 dark:text-amber-300" data-testid="ai-context-truncated">
          {t('ai.chat.contextTruncated')}
        </div>
      )}
      <div className="border-t p-3">
        <div className="flex items-end gap-2">
          <Textarea
            ref={input}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={placeholder}
            rows={1}
            className="max-h-40 min-h-9 resize-none"
            data-testid="ai-input"
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                send()
              } else if (e.key === 'Escape' && busy) {
                // 回答中：Esc 先停止回答，不關掉視窗
                e.preventDefault()
                e.stopPropagation()
                stopChat(threadKey)
              }
            }}
          />
          {busy ? (
            <Button size="icon-sm" variant="secondary" onClick={() => stopChat(threadKey)} title={t('ai.chat.stop')} aria-label={t('ai.chat.stop')} data-testid="ai-stop">
              <Square className="size-3.5 fill-current" />
            </Button>
          ) : (
            <Button size="icon-sm" onClick={send} disabled={!draft.trim() || state !== 'ready'} title={t('ai.chat.send')} aria-label={t('ai.chat.send')} data-testid="ai-send">
              <ArrowUp className="size-4" />
            </Button>
          )}
        </div>
        <div className="mt-1.5 truncate text-[11px] text-muted-foreground" data-testid="ai-model">
          {conn.model}
        </div>
      </div>
    </div>
  )
}

/** 目前打開的頁面（資料夾、「我的任務」、沒開頁面時是 null）和讀它內容的函式。 */
function useCurrentPage() {
  const { host, registry } = useHost()
  const { doc, tree, info } = useWorkspace()
  const current = useNav((s) => s.current)
  const row = useNav((s) => s.row)
  const node = current && current !== TASKS_PAGE ? tree.get(current) : undefined
  const page = node && node.kind !== 'folder' ? node : null
  const getPage = useCallback(
    () => gatherPageContext({ host, registry, workspace: doc }, page ?? undefined, row),
    [host, registry, doc, page, row],
  )
  return { page, row, workspace: info.id, getPage }
}

/** 頁面標題列上的按鈕：打開、關掉側邊的 AI 面板。 */
export function AiButton() {
  const t = useT()
  const open = useAiChat((s) => s.panelOpen)
  const setOpen = useAiChat((s) => s.setPanelOpen)
  return (
    <Button
      variant={open ? 'secondary' : 'ghost'}
      size="sm"
      className="h-7 gap-1 px-2 text-xs"
      onClick={() => setOpen(!open)}
      aria-pressed={open}
      title={`${t('ai.chat.panel')} (${shortcutText('aiPanel')})`}
      data-testid="ai-button"
    >
      <Sparkles className="size-3.5" />
      {t('ai.chat.button')}
    </Button>
  )
}

/**
 * 側邊的 AI 面板（主畫面右邊）：對話跟著目前打開的頁面，筆記、HTML 頁面、資料庫（和點開的資料列）的內容會附給模型。
 * 每一頁有自己的一串對話，換頁再回來還在。
 */
export function AiPanel() {
  const t = useT()
  const open = useAiChat((s) => s.panelOpen)
  const setOpen = useAiChat((s) => s.setPanelOpen)
  const { page, row, workspace, getPage } = useCurrentPage()
  if (!open) return null
  const key = pageThread(workspace, page?.id ?? null)
  const Icon = page ? kindIcon(page.kind) : null
  return (
    <aside className="flex w-96 max-w-[45vw] shrink-0 flex-col border-l bg-background" data-region="ai" data-testid="ai-panel" data-page={page?.id ?? ''}>
      <div className="flex items-center gap-2 border-b px-4 py-2">
        <Sparkles className="size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">{t('ai.chat.panel')}</div>
          <div className="flex items-center gap-1 truncate text-xs text-muted-foreground" data-testid="ai-context">
            {page && Icon ? (
              <>
                <Icon className="size-3 shrink-0" />
                <span className="truncate">{page.title || t('note.titlePlaceholder')}</span>
                {page.kind === 'database' && row && <span className="shrink-0">· {t('ai.chat.openRow')}</span>}
              </>
            ) : (
              t('ai.chat.noPage')
            )}
          </div>
        </div>
        <Button variant="ghost" size="icon-sm" onClick={() => clearChat(key)} title={t('ai.chat.new')} aria-label={t('ai.chat.new')} data-testid="ai-new">
          <SquarePen className="size-4" />
        </Button>
        <Button variant="ghost" size="icon-sm" onClick={() => setOpen(false)} title={t('ai.chat.close')} aria-label={t('ai.chat.close')} data-testid="ai-close">
          <X className="size-4" />
        </Button>
      </div>
      <Conversation
        key={key}
        threadKey={key}
        getPage={getPage}
        placeholder={page ? t('ai.chat.askPage') : t('ai.chat.ask')}
        empty={page ? t('ai.chat.emptyPage', { kind: t(`ai.chat.kinds.${page.kind}`) }) : t('ai.chat.emptyNoPage')}
        autoFocus
        className="flex-1"
      />
    </aside>
  )
}

/**
 * AI 懸浮視窗：快速切換（Ctrl/⌘+P）開著時再按一次就換成它，再按一次回到快速切換。
 * 預設是一般的問答（不附頁面）；勾了「附上目前頁面」才把這一頁的內容給模型。
 */
export function AiQuick() {
  const t = useT()
  const open = useAiChat((s) => s.quickOpen)
  const seed = useAiChat((s) => s.quickSeed)
  const setOpen = useAiChat((s) => s.setQuickOpen)
  const setPanelOpen = useAiChat((s) => s.setPanelOpen)
  const hasTurns = useAiChat((s) => (s.threads[QUICK_THREAD]?.length ?? 0) > 0)
  const { page, getPage } = useCurrentPage()
  const [attach, setAttach] = useState(false)
  const attached = attach && !!page
  return (
    <Dialog open={open} onOpenChange={(o) => setOpen(o)}>
      <DialogContent
        showCloseButton={false}
        className="top-[12vh] flex max-h-[76vh] translate-y-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl"
        data-testid="ai-quick"
      >
        <DialogHeader className="flex-row items-center gap-2 border-b px-4 py-2">
          <Sparkles className="size-4 shrink-0 text-muted-foreground" />
          <DialogTitle className="flex-1 text-sm font-medium">{t('ai.chat.quick')}</DialogTitle>
          <DialogDescription className="sr-only">{t('ai.chat.quickDescription')}</DialogDescription>
          {page && (
            <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground" title={page.title}>
              <input type="checkbox" className="accent-primary" checked={attach} onChange={(e) => setAttach(e.target.checked)} data-testid="ai-quick-attach" />
              {t('ai.chat.attachPage')}
            </label>
          )}
          {hasTurns && (
            <Button variant="ghost" size="icon-sm" onClick={() => clearChat(QUICK_THREAD)} title={t('ai.chat.new')} aria-label={t('ai.chat.new')} data-testid="ai-quick-new">
              <SquarePen className="size-4" />
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            title={t('ai.chat.openPanel')}
            aria-label={t('ai.chat.openPanel')}
            data-testid="ai-quick-to-panel"
            onClick={() => {
              setOpen(false)
              setPanelOpen(true)
            }}
          >
            <PanelRight className="size-4" />
          </Button>
        </DialogHeader>
        <Conversation
          threadKey={QUICK_THREAD}
          getPage={attached ? getPage : undefined}
          placeholder={t('ai.chat.ask')}
          empty={t('ai.chat.emptyQuick', { key: shortcutText('switcher') })}
          seed={seed}
          autoFocus
          className={cn('min-h-0', hasTurns ? 'h-[60vh]' : '')}
        />
      </DialogContent>
    </Dialog>
  )
}

/** 指令面板的「AI 面板」「問 AI」和面板的快捷鍵（哪裡都能按）。 */
export function AiCommands() {
  const open = useAiChat((s) => s.panelOpen)
  const setPanelOpen = useAiChat((s) => s.setPanelOpen)
  const setQuickOpen = useAiChat((s) => s.setQuickOpen)
  useCommand('aiPanel', () => setPanelOpen(!open))
  useCommand('aiQuick', () => {
    useNav.setState({ switcherOpen: false, searchOpen: false })
    setQuickOpen(true)
  })
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || !matchShortcut(e, 'aiPanel')) return
      e.preventDefault()
      const s = useAiChat.getState()
      s.setPanelOpen(!s.panelOpen)
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [])
  return null
}
