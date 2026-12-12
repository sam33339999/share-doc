// AI 對話的畫面：側邊面板（AiPanel，「全域」和「頁面」兩個分頁）和懸浮視窗（AiQuick，快速切換再按一次）共用同一個對話元件。
// 回答是串流的（Host 的 aiStream）；對話的狀態和留存在 ai/chat.ts。規格見 docs/ai-chat-spec.md。
import { MarkdownPreview, type CodeAction } from '@share-doc/editor'
import { i18next, t as translate, useT } from '@share-doc/i18n'
import type { TreeNode } from '@share-doc/model'
import { Button } from '@share-doc/ui-kit/components/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@share-doc/ui-kit/components/dialog'
import { Input } from '@share-doc/ui-kit/components/input'
import { Checkbox } from '@share-doc/ui-kit/components/checkbox'
import { Popover, PopoverContent, PopoverTrigger } from '@share-doc/ui-kit/components/popover'
import { Tabs, TabsList, TabsTrigger } from '@share-doc/ui-kit/components/tabs'
import { Textarea } from '@share-doc/ui-kit/components/textarea'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { BookOpen, ArrowUp, Blocks, Camera, Check, ChevronDown, Copy, CornerDownLeft, Globe, ImagePlus, Loader2, MessageSquare, PanelRight, Paperclip, Pencil, Search, Sparkles, Square, SquarePen, Trash2, TriangleAlert, X } from 'lucide-react'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { toast } from 'sonner'
import {
  attachOf, chatImage, conversationsIn, currentChatId, deleteChat, globalSlot, loadChats, newChat, pageSlot, purgePageChats, quickSlot, renameChat, resetSlot,
  selectChat, sendChat, setAttach, stopChat, treeIsComplete, UNDO_MS, useAiChat, type AttachedPage, type ChatImageRef, type ChatScope, type ChatSlot, type ChatTurn, type Conversation,
  type SearchCall,
} from '../ai/chat'
import { gatherPageContext, MAX_CONTEXT_CHARS, type EmbedMode } from '../ai/context'
import { CHAT_IMAGE_MAX_COUNT, filesFromPaste, prepareImage, type DraftImage } from '../ai/images'
import { AI_PANEL_DEFAULT_WIDTH, AI_PANEL_MAX_RATIO, AI_PANEL_MIN_WIDTH, useAiPanelWidth } from '../ai/panel-width'
import { useIsMobile } from '../mobile'
import { AI_QUICK_DEFAULT_SIZE, AI_QUICK_MAX_RATIO, useAiQuickSize } from '../ai/quick-size'
import { useGenerativeReady, useInstalledSkills, useSharedSkillsSync, useWebSearch } from '../ai/hooks'
import { setSkillEnabled, useSkillPrefs } from '../ai/skills'
import { defaultGenerative, useAiSettings } from '../ai/settings'
import { editorTarget, runCommand, useCommand } from '../commands'
import { openSettings } from '../settings-nav'
import { useHost } from '../host-context'
import { matchShortcut, shortcutText } from '../shortcuts'
import { useNav } from '../stores'
import { TASKS_PAGE } from '../tasks'
import { bookIdOf, bookPage as bookPageId, isSpecialPage } from '../books'
import { useReader, viewWhenNoText } from '../book-notes'
import { useWorkspace } from '../workspace-context'
import { kindIcon } from './TreeView'

const EMPTY: ChatTurn[] = []
/** 對話超過幾段才顯示列表的搜尋框。 */
const SEARCH_AFTER = 8
/** 懸浮視窗下面列出幾段最近的全域對話。 */
const QUICK_RECENT = 3

/**
 * 把回答插到最後一個有焦點的編輯器（游標的位置；選取了文字就取代）。
 * `block`：插入的是一整個區塊（```…```），前後跟同一行的其他文字隔開，不然圍欄不在行首就不算程式碼區塊。
 */
function insertIntoEditor(text: string, block = false): boolean {
  const target = editorTarget()
  if (!target) return false
  const { view, atEnd } = target
  const { doc } = view.state
  const range = atEnd ? { from: doc.length, to: doc.length } : view.state.selection.main
  let insert = text
  if (atEnd) insert = doc.length > 0 ? `\n\n${text}` : text
  else if (block) insert = `${doc.lineAt(range.from).from === range.from ? '' : '\n'}${text}${doc.lineAt(range.to).to === range.to ? '' : '\n'}`
  view.dispatch({ changes: { from: range.from, to: range.to, insert }, selection: { anchor: range.from + insert.length }, scrollIntoView: true, userEvent: 'input.paste' })
  view.focus()
  return true
}

/**
 * 回答裡每個 Mermaid 圖表、程式碼區塊自己的「複製」「插入到游標」：一則回答有好幾版時只拿其中一個。
 * 圖表複製的是含 ```mermaid 的整塊（貼進筆記就是圖表）；一般程式碼只複製內容。插入都是整塊。
 */
function useCodeActions(): CodeAction[] {
  const t = useT()
  return useMemo<CodeAction[]>(
    () => [
      { id: 'copy', label: t('ai.chat.copy'), run: (b) => navigator.clipboard.writeText(b.lang === 'mermaid' ? b.fenced : b.code).then(() => t('ai.chat.copied')) },
      {
        id: 'insert',
        label: t('ai.chat.insert'),
        run: (b) => {
          if (!insertIntoEditor(b.fenced, true)) toast.error(t('ai.chat.noEditor'))
        },
      },
    ],
    [t],
  )
}

/** 列表上的時間：今天 14:02、昨天、12/1（不是今年就加年份）。 */
export function relativeTime(ts: number, now = Date.now(), lng: string | undefined = i18next.language, t = translate): string {
  const d = new Date(ts)
  const today = new Date(now)
  today.setHours(0, 0, 0, 0)
  const day = 86_400_000
  if (ts >= today.getTime()) return t('ai.chat.today', { time: d.toLocaleTimeString(lng, { hour: '2-digit', minute: '2-digit', hour12: false }) })
  if (ts >= today.getTime() - day) return t('ai.chat.yesterday')
  return d.toLocaleDateString(lng, d.getFullYear() === today.getFullYear() ? { month: 'numeric', day: 'numeric' } : { year: 'numeric', month: 'numeric', day: 'numeric' })
}

/** 使用者回合裡的一張圖片（內容從這台裝置的儲存讀；讀不到就顯示一個空框）。 */
function TurnImage({ image }: { image: ChatImageRef }) {
  const t = useT()
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    let made: string | null = null
    void chatImage(image.id).then((blob) => {
      if (!live || !blob) return
      made = URL.createObjectURL(blob)
      setUrl(made)
    })
    return () => {
      live = false
      if (made) URL.revokeObjectURL(made)
    }
  }, [image.id])
  // 先照比例留好位置：圖片讀進來時列表不會跳
  const style = { aspectRatio: `${image.width} / ${image.height}`, width: Math.min(image.width, 240) }
  return url ? (
    <img src={url} alt={t('ai.chat.image')} style={style} className="max-w-full rounded-lg border object-cover" data-testid="ai-turn-image" />
  ) : (
    <div style={style} className="max-w-full rounded-lg border bg-muted" data-testid="ai-turn-image" data-missing />
  )
}

/** 回答裡的連結（搜尋來源、模型給的網址）：在瀏覽器打開。預覽會攔下點擊，沒接這個就點了沒反應。 */
const openAnswerLink = (target: string, kind: 'url' | 'wikilink') => {
  if (kind === 'url' && /^https?:\/\//.test(target)) window.open(target, '_blank', 'noopener')
}

function Turn({ turn, showAttached }: { turn: ChatTurn; showAttached?: boolean }) {
  const t = useT()
  const [copied, setCopied] = useState(false)
  const codeActions = useCodeActions()
  if (turn.role === 'user') {
    return (
      <div className="flex flex-col items-end gap-0.5" data-testid="ai-turn" data-role="user">
        {!!turn.images?.length && (
          <div className="flex max-w-[85%] flex-wrap justify-end gap-1.5">
            {turn.images.map((i) => (
              <TurnImage key={i.id} image={i} />
            ))}
          </div>
        )}
        {turn.content && <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-primary/10 px-3 py-1.5 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{turn.content}</div>}
        {showAttached && turn.attached && (
          <div className="flex max-w-[85%] items-center gap-1 text-[11px] text-muted-foreground" data-testid="ai-attached">
            <Paperclip className="size-3 shrink-0" />
            <span className="truncate">{t('ai.chat.attached', { title: turn.attached.title || t('note.titlePlaceholder') })}</span>
          </div>
        )}
        {!!turn.attached?.embeds?.length && (
          // 嵌入的頁面也一起送出去了：列出是哪幾頁。「頁面」分頁不標「附上」（一定是那一頁），但嵌入的要標：送出的範圍比那一頁大
          <div className="max-w-[85%] text-right text-[11px] text-muted-foreground [overflow-wrap:anywhere]" data-testid="ai-attached-embeds">
            {t(turn.attached.embeds.some((e) => e.brief) ? 'ai.chat.attachedEmbedsBrief' : 'ai.chat.attachedEmbeds', { count: turn.attached.embeds.length, titles: turn.attached.embeds.map((e) => e.title || t('note.titlePlaceholder')).join('、') })}
          </div>
        )}
        {!!turn.attached?.skipped?.length && (
          <div className="max-w-[85%] text-right text-[11px] text-amber-700 dark:text-amber-300 [overflow-wrap:anywhere]" data-testid="ai-attached-skipped">
            {t('ai.chat.embedsSkipped', { titles: turn.attached.skipped.join('、') })}
          </div>
        )}
      </div>
    )
  }
  const streaming = turn.status === 'streaming'
  const searching = !!turn.searches?.some((x) => x.status === 'running')
  return (
    <div className="group/turn min-w-0" data-testid="ai-turn" data-role="assistant" data-status={turn.status}>
      {!!turn.reads?.length && (
        // 模型自己讀了哪些嵌入的頁面（只附摘要時）：看得到它在做什麼
        <div className="mb-2 flex flex-col gap-1" data-testid="ai-reads">
          {turn.reads.map((x) => (
            <div key={x.id} className="flex items-center gap-1.5 text-xs text-muted-foreground" data-testid="ai-read" data-status={x.status}>
              {x.status === 'running' ? <Loader2 className="size-3.5 shrink-0 animate-spin" /> : x.status === 'error' ? <TriangleAlert className="size-3.5 shrink-0" /> : <Paperclip className="size-3.5 shrink-0" />}
              <span className="truncate">
                {t(x.status === 'running' ? 'ai.chat.reading' : x.status === 'error' ? 'ai.chat.readFailed' : 'ai.chat.read', { title: x.title, part: x.part ? t(`ai.chat.readPart.${x.part}`) : '' })}
              </span>
            </div>
          ))}
        </div>
      )}
      {!!turn.skills?.length && (
        // 模型用了哪些 skill、讀了 skill 的哪些檔案
        <div className="mb-2 flex flex-col gap-1" data-testid="ai-skill-uses">
          {turn.skills.map((x) => (
            <div key={x.id} className="flex items-center gap-1.5 text-xs text-muted-foreground" data-testid="ai-skill-use" data-status={x.status} data-skill={x.skill} data-path={x.path ?? ''}>
              {x.status === 'running' ? <Loader2 className="size-3.5 shrink-0 animate-spin" /> : x.status === 'error' ? <TriangleAlert className="size-3.5 shrink-0" /> : <Blocks className="size-3.5 shrink-0" />}
              <span className="truncate">
                {x.path === undefined
                  ? t(x.status === 'running' ? 'ai.chat.skillUsing' : x.status === 'error' ? 'ai.chat.skillFailed' : 'ai.chat.skillUsed', { skill: x.skill })
                  : t(x.status === 'running' ? 'ai.chat.skillReading' : x.status === 'error' ? 'ai.chat.skillReadFailed' : 'ai.chat.skillRead', { skill: x.skill, path: x.path })}
              </span>
            </div>
          ))}
        </div>
      )}
      {!!turn.pages?.length && (
        // 模型把書翻到哪（照順序）
        <div className="mb-2 flex flex-col gap-1" data-testid="ai-page-turns">
          {turn.pages.map((x) => (
            <div key={x.id} className="flex items-center gap-1.5 text-xs text-muted-foreground" data-testid="ai-page-turn" data-status={x.status}>
              {x.status === 'running' ? <Loader2 className="size-3.5 shrink-0 animate-spin" /> : x.status === 'error' ? <TriangleAlert className="size-3.5 shrink-0" /> : <BookOpen className="size-3.5 shrink-0" />}
              <span className="truncate">{x.status === 'running' ? t('ai.chat.turning') : x.status === 'error' ? t('ai.chat.turnFailed') : t('ai.chat.turned', { label: x.label ?? '' })}</span>
            </div>
          ))}
        </div>
      )}
      {!!turn.searches?.length && (
        <div className="mb-2 flex flex-col gap-1" data-testid="ai-searches">
          {turn.searches.map((x) => (
            <SearchItem key={x.id} search={x} />
          ))}
        </div>
      )}
      {turn.content ? (
        <MarkdownPreview embedded text={turn.content} className="sd-ai-answer" onOpenLink={openAnswerLink} codeActions={codeActions} />
      ) : (
        streaming && !searching && !turn.reads?.some((x) => x.status === 'running') && !turn.skills?.some((x) => x.status === 'running') && !turn.pages?.some((x) => x.status === 'running') && <div className="text-sm text-muted-foreground" data-testid="ai-thinking">{t('ai.chat.thinking')}</div>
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
        <div className="sd-touch-show mt-1 flex gap-1 opacity-0 transition-opacity group-hover/turn:opacity-100 focus-within:opacity-100">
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

/** 這個位置目前的對話 ID（null 是空的新對話）和對話本身。 */
const hostname = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

/** 回答中的一次網路搜尋：搜尋中、找到幾筆（點開列出來源）、失敗。 */
function SearchItem({ search }: { search: SearchCall }) {
  const t = useT()
  const results = search.results ?? []
  if (search.status === 'running')
    return (
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground" data-testid="ai-search" data-status="running">
        <Loader2 className="size-3.5 shrink-0 animate-spin" />
        <span className="truncate">{t('ai.chat.searching', { query: search.query })}</span>
      </div>
    )
  if (search.status === 'error')
    return (
      <div className="flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-400" data-testid="ai-search" data-status="error">
        <TriangleAlert className="mt-px size-3.5 shrink-0" />
        <span className="min-w-0 break-words">{t('ai.chat.searchFailed', { query: search.query, error: search.error ?? '' })}</span>
      </div>
    )
  return (
    <details className="group/search text-xs text-muted-foreground" data-testid="ai-search" data-status="done" data-count={results.length}>
      <summary className="flex cursor-pointer list-none items-center gap-1.5 hover:text-foreground">
        <Search className="size-3.5 shrink-0" />
        <span className="truncate">{t('ai.chat.searched', { query: search.query, count: results.length })}</span>
        <ChevronDown className="size-3 shrink-0 transition-transform group-open/search:rotate-180" />
      </summary>
      {results.length > 0 && (
        <ol className="mt-1 ml-5 flex flex-col gap-0.5" data-testid="ai-search-results">
          {results.map((r, i) => (
            <li key={`${i}:${r.url}`} className="min-w-0 truncate">
              <a className="hover:underline" href={r.url} target="_blank" rel="noreferrer" title={r.url}>
                <span className="text-foreground">{r.title}</span> <span>· {hostname(r.url)}</span>
              </a>
            </li>
          ))}
        </ol>
      )}
    </details>
  )
}

function useCurrent(slot: ChatSlot) {
  const id = useAiChat((s) => currentChatId(s, slot))
  const conv = useAiChat((s) => (id ? s.convs[id] : undefined))
  const busy = useAiChat((s) => !!(id && s.busy[id]))
  return { id, conv, busy }
}

/** 這個範圍的對話，最近更新的在前面。 */
function useConversations(slot: ChatSlot): Conversation[] {
  const convs = useAiChat((s) => s.convs)
  const { workspace, scope, page } = slot
  return useMemo(() => conversationsIn(convs, { workspace, scope, ...(scope === 'page' ? { page } : {}) }), [convs, workspace, scope, page])
}

interface ConversationProps {
  slot: ChatSlot
  /** 送出時要附上的頁面（讀最新的內容）；不給就不附。 */
  getPage?: (opts?: { embeds?: EmbedMode }) => Promise<AttachedPage | null>
  placeholder: string
  /** 還沒有對話時顯示的說明。 */
  empty: string
  /** 使用者的回合下面顯示附上了哪一頁（全域對話）。 */
  showAttached?: boolean
  /** 輸入框上面的一行（全域對話的「附上目前頁面」）。 */
  above?: ReactNode
  /** 還沒有對話時，輸入框下面顯示的東西（懸浮視窗的最近對話）。 */
  belowEmpty?: ReactNode
  /** 打開時預先填入的字。 */
  seed?: string | null
  autoFocus?: boolean
  /** 接收閱讀器送來的東西（選取的文字、截圖）：放進輸入框，不直接送出。 */
  acceptAsk?: boolean
  className?: string
}

/** 輸入框上還沒送出的一張圖片。 */
interface Pending extends DraftImage {
  key: number
  url: string
}
let pendingSeq = 0
/** 已經放進輸入框的那一次「問 AI」（面板關著時按的，打開後才收）。 */
let consumedAsk = 0
const hasFiles = (e: { dataTransfer: DataTransfer | null }) => !!e.dataTransfer?.types.includes('Files')

/**
 * 對話：訊息列表＋輸入框。Enter 送出、Shift+Enter 換行、回答中按 Esc 或停止鍵停下來。
 * 圖片可以貼上、拖進來、按按鈕選檔；送出前縮圖顯示在輸入框上面，可以移除。
 */
function ConversationView({ slot, getPage, placeholder, empty, showAttached, above, belowEmpty, seed, autoFocus, acceptAsk, className }: ConversationProps) {
  const t = useT()
  const { host } = useHost()
  const { id, conv, busy } = useCurrent(slot)
  const turns = conv?.turns ?? EMPTY
  const { state, conn } = useGenerativeReady()
  const webSearch = useWebSearch()
  const search = webSearch.target
  const skills = useInstalledSkills().active
  const [draft, setDraft] = useState(seed ?? '')
  const [images, setImages] = useState<Pending[]>([])
  /** 還在處理（縮小）的圖片有幾張：處理完才能送出。 */
  const [preparing, setPreparing] = useState(0)
  const [dragging, setDragging] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const pending = useRef(images)
  pending.current = images
  // 關掉時放掉縮圖的網址
  useEffect(() => () => pending.current.forEach((i) => URL.revokeObjectURL(i.url)), [])

  const addFiles = useCallback(
    (files: readonly File[]) => {
      const room = CHAT_IMAGE_MAX_COUNT - pending.current.length
      // 沒有類型的檔案也試試看（有些來源不給類型），解不開再說
      const picked = files.filter((f) => !f.type || f.type.startsWith('image/'))
      if (picked.length < files.length) toast.error(t('ai.chat.imageOnly'))
      if (picked.length > room) toast.error(t('ai.chat.imageTooMany', { count: CHAT_IMAGE_MAX_COUNT }))
      for (const file of picked.slice(0, Math.max(0, room))) {
        setPreparing((n) => n + 1)
        prepareImage(file)
          .then(
            (img) =>
              setImages((list) => {
                if (list.length >= CHAT_IMAGE_MAX_COUNT) return list
                return [...list, { ...img, key: ++pendingSeq, url: URL.createObjectURL(img.blob) }]
              }),
            () => void toast.error(t('ai.chat.imageFailed', { name: file.name || t('ai.chat.image') })),
          )
          .finally(() => setPreparing((n) => n - 1))
      }
    },
    [t],
  )
  const removeImage = (key: number) =>
    setImages((list) => {
      const gone = list.find((i) => i.key === key)
      if (gone) URL.revokeObjectURL(gone.url)
      return list.filter((i) => i.key !== key)
    })
  const input = useRef<HTMLTextAreaElement>(null)
  const list = useRef<HTMLDivElement>(null)
  /** 使用者往上捲去看前面的內容時，新的字進來不要把畫面拉回最下面。 */
  const stick = useRef(true)
  const lastAttached = useMemo(() => turns.findLast((x) => x.role === 'user')?.attached, [turns])
  const truncated = !!lastAttached?.truncated
  /** 嵌入的頁面每次都附完整內容（預設是太大就只附摘要、模型需要時自己讀）。 */
  const [fullEmbeds, setFullEmbeds] = useState(false)
  const briefEmbeds = !!lastAttached?.embeds?.some((e) => e.brief)
  const truncatedEmbeds = useMemo(() => (lastAttached?.embeds ?? []).filter((e) => e.truncated).map((e) => e.title), [lastAttached])

  useEffect(() => {
    if (seed) setDraft(seed)
  }, [seed])
  // 閱讀器的「問 AI」：選取的文字（引用的格式）接在輸入框前面、截圖變成附件，焦點放到輸入框讓使用者接著打問題
  const askSeq = useReader((r) => r.askSeq)
  useEffect(() => {
    if (!acceptAsk || askSeq === consumedAsk) return
    consumedAsk = askSeq
    const { text, images: shots } = useReader.getState().ask
    if (text) setDraft((d) => text + d)
    if (shots.length) addFiles(shots.map((b, i) => new File([b], `screenshot-${i + 1}.png`, { type: b.type || 'image/png' })))
    requestAnimationFrame(() => {
      const el = input.current
      if (!el) return
      el.focus()
      el.setSelectionRange(el.value.length, el.value.length)
      el.scrollTop = el.scrollHeight
    })
  }, [acceptAsk, askSeq, addFiles])
  useEffect(() => {
    if (autoFocus && state === 'ready') input.current?.focus()
  }, [autoFocus, state, id])
  // 換了一段對話：捲到最下面
  useEffect(() => {
    stick.current = true
  }, [id])

  useLayoutEffect(() => {
    const el = list.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [turns])

  // 書：把閱讀區現在的畫面附上來（圖表、公式、掃描頁這種文字抓不到的）
  const captureView = useReader((r) => (acceptAsk ? r.capture : null))
  const [capturing, setCapturing] = useState(false)
  const attachView = async () => {
    if (!captureView || capturing) return
    setCapturing(true)
    try {
      const shot = await captureView()
      if (shot) addFiles([new File([shot], 'screenshot.png', { type: 'image/png' })])
      else toast.error(t('ai.chat.viewHidden'))
    } catch (e) {
      toast.error(t('error.generic', { message: String(e) }))
    } finally {
      setCapturing(false)
    }
  }

  const send = useCallback(async () => {
    const text = draft.trim()
    if ((!text && !images.length) || preparing || busy || state !== 'ready') return
    setDraft('')
    setImages([])
    for (const i of images) URL.revokeObjectURL(i.url)
    stick.current = true
    const shots: DraftImage[] = images.map(({ blob, mime, width, height }) => ({ blob, mime, width, height }))
    // 書裡正在看的這一頁沒有文字（掃描版、整頁是圖）、使用者也沒有自己附圖：自動附上目前的畫面，不然模型什麼都看不到
    if (acceptAsk && !shots.length) {
      const view = await viewWhenNoText()
      const auto = view && (await prepareImage(view).catch(() => null))
      if (auto) shots.push(auto)
    }
    void sendChat(slot, text, { host, target: conn, page: getPage && (() => getPage({ embeds: fullEmbeds ? 'full' : 'auto' })), search, images: shots, skills })
  }, [draft, images, preparing, busy, state, slot, host, conn, getPage, fullEmbeds, search, skills, acceptAsk])
  const canAttach = state !== 'setup'

  return (
    <div
      className={cn('relative flex min-h-0 flex-col', className)}
      data-testid="ai-conversation"
      data-conversation={id ?? ''}
      onDragOver={(e) => {
        if (!canAttach || !hasFiles(e)) return
        e.preventDefault()
        setDragging(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false)
      }}
      onDrop={(e) => {
        if (!canAttach || !hasFiles(e)) return
        e.preventDefault()
        setDragging(false)
        addFiles([...e.dataTransfer.files])
      }}
    >
      {dragging && (
        <div className="pointer-events-none absolute inset-1 z-10 flex items-center justify-center rounded-lg border-2 border-dashed border-primary bg-background/80 text-sm text-muted-foreground" data-testid="ai-image-drop">
          {t('ai.chat.imageDrop')}
        </div>
      )}
      <div
        ref={list}
        className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3"
        data-testid="ai-messages"
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
        }}
      >
        {turns.length === 0 && state !== 'setup' && <p className="text-sm text-muted-foreground">{empty}</p>}
        {turns.length === 0 && (
          // 聽說「AI 可以分類」的人第一個會點這裡：分類不在對話裡，指過去
          <button type="button" className="mt-3 block text-left text-xs text-muted-foreground underline hover:text-foreground" onClick={() => openSettings('workspace', 'labels')} data-testid="ai-open-classify">
            {t('ai.chat.classifyLink')}
          </button>
        )}
        {turns.map((turn) => (
          <Turn key={turn.id} turn={turn} showAttached={showAttached} />
        ))}
      </div>
      {truncated && (
        <div className="border-t bg-amber-500/10 px-4 py-1.5 text-xs text-amber-700 dark:text-amber-300" data-testid="ai-context-truncated">
          {t('ai.chat.contextTruncated')}
        </div>
      )}
      {(briefEmbeds || fullEmbeds) && (
        <div className="flex items-start gap-2 border-t px-4 py-1.5 text-xs text-muted-foreground" data-testid="ai-embeds-mode" data-mode={fullEmbeds ? 'full' : 'brief'}>
          <span className="min-w-0 flex-1">{t(fullEmbeds ? 'ai.chat.embedsFull' : 'ai.chat.embedsBrief')}</span>
          <button type="button" className="shrink-0 underline hover:text-foreground" onClick={() => setFullEmbeds((v) => !v)} data-testid="ai-embeds-mode-toggle">
            {t(fullEmbeds ? 'ai.chat.embedsUseBrief' : 'ai.chat.embedsUseFull')}
          </button>
        </div>
      )}
      {!!truncatedEmbeds.length && (
        <div className="border-t bg-amber-500/10 px-4 py-1.5 text-xs text-amber-700 dark:text-amber-300" data-testid="ai-embeds-truncated">
          {t('ai.chat.embedsTruncated', { titles: truncatedEmbeds.join('、') })}
        </div>
      )}
      {state === 'setup' ? (
        // 還沒設定好（或 key 被刪了）：之前的對話照樣看得到，輸入框換成設定的說明
        <div className="flex flex-col items-start gap-3 border-t p-4 text-sm" data-testid="ai-setup">
          <p className="text-muted-foreground">{t('ai.chat.setup')}</p>
          <Button size="sm" onClick={() => runCommand('aiSettings')} data-testid="ai-open-settings">
            {t('ai.chat.openSettings')}
          </Button>
        </div>
      ) : (
        <div className="border-t p-3">
          {above}
          {(images.length > 0 || preparing > 0) && (
            <div className="mb-2 flex flex-wrap gap-1.5" data-testid="ai-image-drafts">
              {images.map((i) => (
                <div key={i.key} className="group/img relative size-14" data-testid="ai-image-draft">
                  <img src={i.url} alt={t('ai.chat.image')} className="size-full rounded-md border object-cover" />
                  <button
                    type="button"
                    className="absolute -top-1.5 -right-1.5 flex size-4 items-center justify-center rounded-full border bg-background text-muted-foreground shadow-sm hover:text-foreground"
                    onClick={() => removeImage(i.key)}
                    title={t('ai.chat.imageRemove')}
                    aria-label={t('ai.chat.imageRemove')}
                    data-testid="ai-image-remove"
                  >
                    <X className="size-3" />
                  </button>
                </div>
              ))}
              {preparing > 0 && (
                <div className="flex size-14 items-center justify-center rounded-md border bg-muted" data-testid="ai-image-preparing">
                  <Loader2 className="size-4 animate-spin text-muted-foreground" />
                </div>
              )}
            </div>
          )}
          <div className="flex items-end gap-2">
            <input
              ref={picker}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              multiple
              hidden
              data-testid="ai-image-input"
              onChange={(e) => {
                addFiles([...(e.target.files ?? [])])
                e.target.value = ''
              }}
            />
            <Button size="icon-sm" variant="ghost" className="text-muted-foreground" onClick={() => picker.current?.click()} title={t('ai.chat.imageAdd')} aria-label={t('ai.chat.imageAdd')} data-testid="ai-image-pick">
              <ImagePlus className="size-4" />
            </Button>
            {captureView && (
              <Button size="icon-sm" variant="ghost" className="text-muted-foreground" onClick={() => void attachView()} disabled={capturing} title={t('ai.chat.viewAdd')} aria-label={t('ai.chat.viewAdd')} data-testid="ai-view-capture">
                <Camera className="size-4" />
              </Button>
            )}
            <Textarea
              ref={input}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder={placeholder}
              rows={1}
              className="max-h-40 min-h-9 resize-none"
              data-testid="ai-input"
              onPaste={(e) => {
                const files = filesFromPaste(e.clipboardData)
                if (!files) return
                e.preventDefault()
                addFiles(files)
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void send()
                } else if (e.key === 'Escape' && busy && id) {
                  // 回答中：Esc 先停止回答，不關掉視窗
                  e.preventDefault()
                  e.stopPropagation()
                  stopChat(id)
                }
              }}
            />
            {busy && id ? (
              <Button size="icon-sm" variant="secondary" onClick={() => stopChat(id)} title={t('ai.chat.stop')} aria-label={t('ai.chat.stop')} data-testid="ai-stop">
                <Square className="size-3.5 fill-current" />
              </Button>
            ) : (
              <Button size="icon-sm" onClick={() => void send()} disabled={(!draft.trim() && !images.length) || preparing > 0 || state !== 'ready'} title={t('ai.chat.send')} aria-label={t('ai.chat.send')} data-testid="ai-send">
                <ArrowUp className="size-4" />
              </Button>
            )}
          </div>
          <div className="mt-1.5 flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
            <span className="truncate" data-testid="ai-model">
              {conn.model}
            </span>
            {webSearch.enabled && (
              <button
                type="button"
                className={cn('flex shrink-0 items-center gap-1 hover:text-foreground', !search && 'text-amber-700 dark:text-amber-400')}
                onClick={() => openSettings('ai', 'webSearch')}
                title={search ? t('ai.chat.webSearchOn', { engine: t(`ai.search.engines.${search.engine}`) }) : t('ai.chat.webSearchSetup')}
                data-testid="ai-web-search"
                data-ready={!!search}
              >
                <Globe className="size-3" />
                {search ? t(`ai.search.engines.${search.engine}`) : t('ai.chat.webSearchNotReady')}
              </button>
            )}
            <SkillsChip />
          </div>
          {turns.length === 0 && belowEmpty}
        </div>
      )}
    </div>
  )
}

/**
 * 輸入框下面的「Skill：N 個」：點開可以暫停所有 skill、個別開關（只影響這台裝置），或打開設定。
 * 一個 skill 都沒裝時不顯示。
 */
function SkillsChip() {
  const t = useT()
  const { skills, active, pending, paused } = useInstalledSkills()
  const setPaused = useSkillPrefs((s) => s.setPaused)
  const [open, setOpen] = useState(false)
  const pauseId = useId()
  if (!skills.length && !pending.length) return null
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn('flex shrink-0 items-center gap-1 hover:text-foreground', paused && 'text-amber-700 dark:text-amber-400')}
          title={paused ? t('ai.chat.skillsPausedHint') : active.length ? t('ai.chat.skillsOnHint', { names: active.map((s) => s.name).join('、') }) : t('ai.chat.skillsNoneHint')}
          data-testid="ai-skills-chip"
          data-count={active.length}
          data-paused={paused}
        >
          <Blocks className="size-3" />
          {paused ? t('ai.chat.skillsPaused') : t('ai.chat.skillsOn', { count: active.length })}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side="top" className="w-72 gap-2 p-3" data-testid="ai-skills-menu">
        <div className="flex items-start gap-2">
          <Checkbox id={pauseId} className="mt-0.5" checked={paused} onCheckedChange={(v) => setPaused(v === true)} data-testid="ai-skills-pause" />
          <label htmlFor={pauseId} className="flex flex-col gap-0.5">
            <span className="text-sm">{t('ai.chat.skillsPause')}</span>
            <span className="text-xs text-muted-foreground">{t('ai.chat.skillsPauseHint')}</span>
          </label>
        </div>
        <ul className={cn('flex max-h-56 flex-col gap-1.5 overflow-y-auto border-t pt-2', paused && 'opacity-50')}>
          {skills.map((s) => (
            <li key={s.id} className="flex items-start gap-2" data-testid="ai-skills-menu-item" data-skill={s.id} data-enabled={s.enabled}>
              <Checkbox
                className="mt-0.5"
                checked={s.enabled}
                disabled={paused}
                onCheckedChange={(v) => void setSkillEnabled(s, v === true)}
                aria-label={t('ai.skills.enable', { name: s.name })}
                data-testid="ai-skills-menu-toggle"
              />
              <span className="flex min-w-0 flex-col">
                <span className="text-sm [overflow-wrap:anywhere]">{s.name}</span>
                <span className="line-clamp-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">{s.description}</span>
              </span>
            </li>
          ))}
          {pending.map((s) => (
            <li key={s.id} className="flex items-center gap-2 text-xs text-muted-foreground" data-testid="ai-skills-menu-pending">
              <Loader2 className="size-3.5 shrink-0 animate-spin" />
              {t('ai.skills.downloading', { name: s.name })}
            </li>
          ))}
        </ul>
        <button
          type="button"
          className="self-start text-xs text-muted-foreground underline hover:text-foreground"
          onClick={() => {
            setOpen(false)
            openSettings('ai', 'skills')
          }}
          data-testid="ai-skills-manage"
        >
          {t('ai.chat.skillsManage')}
        </button>
      </PopoverContent>
    </Popover>
  )
}

/** 全域對話的「附上目前頁面：週會」。 */
function AttachToggle({ slot, page, testId }: { slot: ChatSlot; page: OpenPage; testId: string }) {
  const t = useT()
  const checked = useAiChat((s) => attachOf(s, slot))
  const title = page.title || t('note.titlePlaceholder')
  return (
    <label className="mb-2 flex min-w-0 cursor-pointer items-center gap-1.5 text-xs text-muted-foreground" title={title}>
      <input type="checkbox" className="accent-primary" checked={checked} onChange={(e) => setAttach(slot, e.target.checked)} data-testid={testId} />
      <span className="truncate">{t('ai.chat.attachCurrent', { title })}</span>
    </label>
  )
}

/** 刪除一段對話：目前這一段的話換成列表裡的下一段（沒有了就是空的新對話），跳一個可以復原的通知。 */
function removeConversation(slot: ChatSlot, list: readonly Conversation[], conv: Conversation) {
  const wasCurrent = currentChatId(useAiChat.getState(), slot) === conv.id
  if (wasCurrent) {
    const i = list.findIndex((c) => c.id === conv.id)
    selectChat(slot, list[i + 1]?.id ?? list[i - 1]?.id ?? null)
  }
  const undo = deleteChat(conv.id)
  toast(i18next.t('ai.chat.deleted', { title: conv.title }), {
    duration: UNDO_MS,
    action: {
      label: i18next.t('ai.chat.undo'),
      onClick: () => {
        if (undo() && wasCurrent) selectChat(slot, conv.id)
      },
    },
  })
}

function ListItem({ conv, current, onPick, onDelete }: { conv: Conversation; current: boolean; onPick: () => void; onDelete: () => void }) {
  const t = useT()
  const busy = useAiChat((s) => !!s.busy[conv.id])
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState(conv.title)
  if (editing) {
    return (
      <li className="px-1 py-0.5">
        <Input
          autoFocus
          className="h-7 text-sm"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onFocus={(e) => e.currentTarget.select()}
          onBlur={() => {
            renameChat(conv.id, name)
            setEditing(false)
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter') {
              e.preventDefault()
              renameChat(conv.id, name)
              setEditing(false)
            } else if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              setName(conv.title)
              setEditing(false)
            }
          }}
          data-testid="ai-list-rename-input"
        />
      </li>
    )
  }
  return (
    <li className="group/item flex items-center gap-0.5 rounded-md pr-1 hover:bg-accent" data-testid="ai-list-item" data-current={current} data-busy={busy} data-id={conv.id}>
      <button
        type="button"
        className={cn('flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm focus-visible:bg-accent focus-visible:outline-none', current && 'font-medium')}
        onClick={onPick}
      >
        <span className="flex size-3.5 shrink-0 items-center justify-center">
          {busy ? (
            <Loader2 className="size-3.5 animate-spin text-muted-foreground" aria-label={t('ai.chat.answering')} />
          ) : current ? (
            <Check className="size-3.5" />
          ) : null}
        </span>
        <span className="min-w-0 flex-1 truncate" data-testid="ai-list-title">
          {conv.title}
        </span>
        <span className="shrink-0 text-xs text-muted-foreground">{relativeTime(conv.updated)}</span>
      </button>
      <div className="sd-touch-show flex shrink-0 gap-0.5 opacity-0 transition-opacity group-hover/item:opacity-100 focus-within:opacity-100">
        <Button variant="ghost" size="icon-xs" title={t('ai.chat.rename')} aria-label={t('ai.chat.rename')} onClick={() => (setName(conv.title), setEditing(true))} data-testid="ai-list-rename">
          <Pencil className="size-3" />
        </Button>
        <Button variant="ghost" size="icon-xs" title={t('ai.chat.delete')} aria-label={t('ai.chat.delete')} onClick={onDelete} data-testid="ai-list-delete">
          <Trash2 className="size-3" />
        </Button>
      </div>
    </li>
  )
}

/** 目前這段對話的標題；點開是這個範圍的對話列表（切換、重新命名、刪除）。 */
function ChatTitleMenu({ slot }: { slot: ChatSlot }) {
  const t = useT()
  const { id, conv } = useCurrent(slot)
  const list = useConversations(slot)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  useEffect(() => {
    if (!open) setQuery('')
  }, [open])
  const q = query.trim().toLocaleLowerCase()
  const shown = q ? list.filter((c) => c.title.toLocaleLowerCase().includes(q)) : list
  const title = conv?.title ?? t('ai.chat.untitled')
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex w-full min-w-0 items-center gap-1 rounded-md px-1 py-0.5 text-left text-sm hover:bg-accent"
          title={t('ai.chat.list')}
          data-testid="ai-title"
          data-conversation={id ?? ''}
        >
          <span className={cn('truncate', !conv && 'text-muted-foreground')}>{title}</span>
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 gap-1 p-1" data-testid="ai-list">
        {list.length > SEARCH_AFTER && (
          <Input autoFocus className="mb-1 h-7 text-sm" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('ai.chat.search')} data-testid="ai-list-search" />
        )}
        {shown.length === 0 ? (
          <p className="px-2 py-1.5 text-sm text-muted-foreground">{list.length ? t('ai.chat.noMatch') : t('ai.chat.noChats')}</p>
        ) : (
          <ul className="max-h-80 overflow-y-auto">
            {shown.map((c) => (
              <ListItem
                key={c.id}
                conv={c}
                current={c.id === id}
                onPick={() => {
                  selectChat(slot, c.id)
                  setOpen(false)
                }}
                onDelete={() => removeConversation(slot, list, c)}
              />
            ))}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  )
}

/** AI 對話眼中「目前的頁面」：檔案樹的頁面，或閱讀器裡開著的書。 */
interface OpenPage {
  id: string
  title: string
  kind: AttachedPage['kind']
}

/** 沒有文字的部分（掃描版的 PDF）交給模型的說明。 */
const NO_BOOK_TEXT = '(This part of the book has no extractable text, for example scanned pages. A screenshot of what the user sees is attached to their message when one could be taken. If there is no image, tell them to attach one with the camera button next to the chat input, or with "Mark & capture" in the reader.)'

/** 目前打開的頁面（資料夾、「我的任務」、沒開頁面時是 null）和讀它內容的函式。 */
function useCurrentPage() {
  const { host, registry } = useHost()
  const { doc, tree, info } = useWorkspace()
  const current = useNav((s) => s.current)
  const row = useNav((s) => s.row)
  const reader = useReader((s) => s.current)
  const node = current && !isSpecialPage(current) ? tree.get(current) : undefined
  // 書：閱讀器開著（讀得到內容）才算
  const book = current && reader && bookIdOf(current) === reader.bookId ? reader : null
  const page = useMemo<OpenPage | null>(
    () => (book ? { id: current!, title: book.title, kind: 'book' } : node && node.kind !== 'folder' ? { id: node.id, title: node.title, kind: node.kind } : null),
    [book, current, node],
  )
  const getPage = useCallback(async (opts: { embeds?: EmbedMode } = {}): Promise<AttachedPage | null> => {
    if (book) {
      const part = await book.read()
      const text = part.text.trim() || NO_BOOK_TEXT
      return { id: bookPageId(book.bookId), kind: 'book', title: `${book.title} — ${part.label}`, text: text.slice(0, MAX_CONTEXT_CHARS), truncated: text.length > MAX_CONTEXT_CHARS, book: book.nav }
    }
    if (!node || node.kind === 'folder') return null
    const ctx = await gatherPageContext({ host, registry, workspace: doc, nodes: tree }, node, row, opts)
    return ctx && { ...ctx, id: node.id }
  }, [host, registry, doc, tree, node, row, book])
  return { page, row: book ? null : row, workspace: info.id, getPage }
}

/** 頁面標題列上的按鈕：打開側邊 AI 面板的「頁面」分頁（已經開在「頁面」分頁就關掉）。 */
export function AiButton() {
  const t = useT()
  const open = useAiChat((s) => s.panelOpen)
  const tab = useAiChat((s) => s.tab)
  const setOpen = useAiChat((s) => s.setPanelOpen)
  const active = open && tab === 'page'
  return (
    <Button
      variant={active ? 'secondary' : 'ghost'}
      size="sm"
      className="h-7 gap-1 px-2 text-xs"
      onClick={() => (active ? setOpen(false) : setOpen(true, 'page'))}
      aria-pressed={active}
      title={`${t('ai.chat.panel')} (${shortcutText('aiPanel')})`}
      data-testid="ai-button"
    >
      <Sparkles className="size-3.5" />
      {t('ai.chat.button')}
    </Button>
  )
}

/** AI 面板左邊的拖曳把手：拖曳改寬度（往左拖變寬），按兩下恢復預設。跟側欄的把手同一套操作。 */
function PanelResizeHandle() {
  const t = useT()
  const setWidth = useAiPanelWidth((s) => s.setWidth)
  const save = useAiPanelWidth((s) => s.save)
  const drag = useRef<{ x: number; width: number } | null>(null)
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    // 從畫面上實際的寬度開始算（視窗窄的時候 max-width 會讓它比存的數字窄）
    drag.current = { x: e.clientX, width: e.currentTarget.parentElement?.getBoundingClientRect().width ?? useAiPanelWidth.getState().width }
  }
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current) setWidth(drag.current.width - (e.clientX - drag.current.x))
  }
  const end = () => {
    if (!drag.current) return
    drag.current = null
    save()
  }
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t('ai.chat.resize')}
      title={t('ai.chat.resize')}
      className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize touch-none after:absolute after:inset-y-0 after:left-1/2 after:w-px after:-translate-x-1/2 after:bg-transparent after:transition-colors hover:after:bg-ring active:after:bg-ring"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={() => {
        setWidth(AI_PANEL_DEFAULT_WIDTH)
        save()
      }}
      data-testid="ai-panel-resize"
    />
  )
}

/**
 * 側邊的 AI 面板（主畫面右邊），兩個分頁：
 * - 全域：不屬於任何頁面的對話，切文章不會換掉；勾了「附上目前頁面」才附上目前打開的那一頁。
 * - 頁面：目前打開的這一頁的對話，一律附上這一頁（筆記、HTML 頁面、資料庫和點開的資料列）。切到別篇換成那一頁最近的那段。
 */
export function AiPanel() {
  const t = useT()
  const open = useAiChat((s) => s.panelOpen)
  const tab = useAiChat((s) => s.tab)
  const setTab = useAiChat((s) => s.setTab)
  const setOpen = useAiChat((s) => s.setPanelOpen)
  const width = useAiPanelWidth((s) => s.width)
  const mobile = useIsMobile()
  const { page, row, workspace, getPage } = useCurrentPage()
  const pageId = page?.id ?? null
  const slot = useMemo(() => (tab === 'page' && pageId ? pageSlot(workspace, pageId) : globalSlot(workspace)), [tab, pageId, workspace])
  // 切到別篇文章：「頁面」分頁顯示那一頁最近的那段對話
  useEffect(() => {
    if (pageId) resetSlot(pageSlot(workspace, pageId))
  }, [workspace, pageId])
  if (!open) return null
  const Icon = page ? (page.kind === 'book' ? BookOpen : kindIcon(page.kind)) : null
  const pageTabOff = tab === 'page' && !page
  const switchTab = (next: ChatScope) => {
    if (next === tab) return
    // 進到某個分頁時顯示最近更新的那段對話
    if (next === 'page' && pageId) resetSlot(pageSlot(workspace, pageId))
    else if (next === 'global') resetSlot(globalSlot(workspace))
    setTab(next)
  }
  return (
    <aside
      // 手機版面：蓋滿畫面（關掉回到頁面），不能拖寬度
      className={mobile ? 'sd-mobile-sheet flex flex-col' : 'relative flex shrink-0 flex-col border-l bg-background'}
      style={mobile ? undefined : { width, minWidth: `min(${AI_PANEL_MIN_WIDTH}px, 80vw)`, maxWidth: `${AI_PANEL_MAX_RATIO * 100}vw` }}
      data-region="ai"
      data-testid="ai-panel"
      data-page={pageId ?? ''}
      data-tab={tab}
    >
      {!mobile && <PanelResizeHandle />}
      <div className="flex flex-col gap-1.5 border-b px-4 pt-2 pb-1.5">
        <div className="flex items-center gap-2">
          <Sparkles className="size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1 text-sm font-medium">{t('ai.chat.panel')}</div>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => newChat(slot)}
            disabled={pageTabOff}
            title={t('ai.chat.new')}
            aria-label={t('ai.chat.new')}
            data-testid="ai-new"
          >
            <SquarePen className="size-4" />
          </Button>
          <Button variant="ghost" size="icon-sm" onClick={() => setOpen(false)} title={t('ai.chat.close')} aria-label={t('ai.chat.close')} data-testid="ai-close">
            <X className="size-4" />
          </Button>
        </div>
        <Tabs value={tab} onValueChange={(v) => switchTab(v as ChatScope)}>
          <TabsList className="w-full" data-testid="ai-tabs">
            <TabsTrigger value="global" data-testid="ai-tab-global">
              {t('ai.chat.tabGlobal')}
            </TabsTrigger>
            <TabsTrigger value="page" data-testid="ai-tab-page" title={page ? undefined : t('ai.chat.tabPageDisabled')} className={cn(!page && 'opacity-60')}>
              {t('ai.chat.tabPage')}
            </TabsTrigger>
          </TabsList>
        </Tabs>
        {!pageTabOff && <ChatTitleMenu key={slot.key} slot={slot} />}
        {tab === 'page' && page && Icon && (
          <div className="flex items-center gap-1 truncate px-1 text-xs text-muted-foreground" data-testid="ai-context">
            <Icon className="size-3 shrink-0" />
            <span className="truncate">{page.title || t('note.titlePlaceholder')}</span>
            {page.kind === 'database' && row && <span className="shrink-0">· {t('ai.chat.openRow')}</span>}
          </div>
        )}
      </div>
      {pageTabOff ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-sm text-muted-foreground" data-testid="ai-page-off">
          <MessageSquare className="size-5" />
          {t('ai.chat.tabPageDisabled')}
        </div>
      ) : tab === 'page' && page ? (
        <ConversationView
          key={slot.key}
          slot={slot}
          getPage={getPage}
          placeholder={t('ai.chat.askPage')}
          empty={page.kind === 'book' ? t('ai.chat.emptyBook') : t('ai.chat.emptyPage', { kind: t(`ai.chat.kinds.${page.kind}`) })}
          acceptAsk={page.kind === 'book'}
          autoFocus
          className="flex-1"
        />
      ) : (
        <GlobalConversation key={slot.key} slot={slot} page={page} getPage={getPage} className="flex-1" />
      )}
    </aside>
  )
}

/** 全域對話（側邊面板的「全域」分頁）：勾了「附上目前頁面」才附。 */
function GlobalConversation({ slot, page, getPage, className }: { slot: ChatSlot; page: OpenPage | null; getPage: (opts?: { embeds?: EmbedMode }) => Promise<AttachedPage | null>; className?: string }) {
  const t = useT()
  const attach = useAiChat((s) => attachOf(s, slot))
  return (
    <ConversationView
      slot={slot}
      getPage={attach && page ? getPage : undefined}
      placeholder={t('ai.chat.ask')}
      empty={t('ai.chat.emptyGlobal')}
      showAttached
      above={page && <AttachToggle slot={slot} page={page} testId="ai-attach" />}
      autoFocus
      className={className}
    />
  )
}

/** 懸浮視窗裡，還沒問問題時列出最近幾段全域對話，點了接著聊。 */
function QuickRecent({ slot }: { slot: ChatSlot }) {
  const t = useT()
  const list = useConversations(globalSlot(slot.workspace)).slice(0, QUICK_RECENT)
  if (!list.length) return null
  return (
    <div className="mt-3" data-testid="ai-quick-recent">
      <div className="mb-1 text-[11px] text-muted-foreground">{t('ai.chat.recent')}</div>
      <ul>
        {list.map((c) => (
          <li key={c.id}>
            <button
              type="button"
              className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-sm hover:bg-accent"
              onClick={() => selectChat(slot, c.id)}
              data-testid="ai-quick-recent-item"
            >
              <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{c.title}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{relativeTime(c.updated)}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

/**
 * AI 懸浮視窗：快速切換（Ctrl/⌘+P）開著時再按一次就換成它，再按一次回到快速切換。
 * 對話是全域對話：每次打開是空的新對話（2 分鐘內再打開回到剛剛那一段），下面列出最近的全域對話。
 * 預設不附頁面；勾了「附上目前頁面」才把這一頁的內容給模型。「停靠到側邊」在側邊面板的「全域」分頁接著同一段。
 */
export function AiQuick() {
  const t = useT()
  const open = useAiChat((s) => s.quickOpen)
  const seed = useAiChat((s) => s.quickSeed)
  const setOpen = useAiChat((s) => s.setQuickOpen)
  const { page, workspace, getPage } = useCurrentPage()
  const slot = useMemo(() => quickSlot(workspace), [workspace])
  const { id, conv } = useCurrent(slot)
  const attach = useAiChat((s) => attachOf(s, slot))
  const hasTurns = !!conv?.turns.length
  const width = useAiQuickSize((s) => s.width)
  const height = useAiQuickSize((s) => s.height)
  return (
    <Dialog open={open} onOpenChange={(o) => setOpen(o)}>
      <DialogContent
        showCloseButton={false}
        className="top-[8vh] flex translate-y-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-none"
        // 還沒有對話內容：高度跟著內容（只有輸入框和最近的對話）；有內容後用記住的高度
        style={{ width, maxWidth: `${AI_QUICK_MAX_RATIO.width * 100}vw`, height: hasTurns ? height : undefined, maxHeight: `${AI_QUICK_MAX_RATIO.height * 100}vh` }}
        data-testid="ai-quick"
        data-conversation={id ?? ''}
      >
        <DialogHeader className="flex-row items-center gap-2 border-b px-4 py-2">
          <Sparkles className="size-4 shrink-0 text-muted-foreground" />
          <DialogTitle className="min-w-0 flex-1 truncate text-sm font-medium">{conv?.title ?? t('ai.chat.quick')}</DialogTitle>
          <DialogDescription className="sr-only">{t('ai.chat.quickDescription')}</DialogDescription>
          {page && (
            <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-xs text-muted-foreground" title={page.title}>
              <input type="checkbox" className="accent-primary" checked={attach} onChange={(e) => setAttach(slot, e.target.checked)} data-testid="ai-quick-attach" />
              {t('ai.chat.attachPage')}
            </label>
          )}
          {hasTurns && (
            <Button variant="ghost" size="icon-sm" onClick={() => newChat(slot)} title={t('ai.chat.new')} aria-label={t('ai.chat.new')} data-testid="ai-quick-new">
              <SquarePen className="size-4" />
            </Button>
          )}
          <Button variant="ghost" size="icon-sm" title={t('ai.chat.dock')} aria-label={t('ai.chat.dock')} data-testid="ai-quick-to-panel" onClick={() => dockQuick(slot)}>
            <PanelRight className="size-4" />
          </Button>
        </DialogHeader>
        <ConversationView
          slot={slot}
          getPage={attach && page ? getPage : undefined}
          placeholder={t('ai.chat.ask')}
          empty={t('ai.chat.emptyQuick', { key: shortcutText('switcher') })}
          showAttached
          belowEmpty={<QuickRecent slot={slot} />}
          seed={seed}
          autoFocus
          className={cn('min-h-0', hasTurns ? 'flex-1' : '')}
        />
        <QuickResizeHandle axis="x" />
        {hasTurns && <QuickResizeHandle axis="y" />}
        {hasTurns && <QuickResizeHandle axis="xy" />}
      </DialogContent>
    </Dialog>
  )
}

const QUICK_HANDLE_CLASS = {
  x: 'inset-y-0 right-0 w-1.5 cursor-ew-resize',
  y: 'inset-x-0 bottom-0 h-1.5 cursor-ns-resize',
  xy: 'right-0 bottom-0 size-3.5 cursor-nwse-resize',
} as const

/**
 * AI 懸浮視窗的拖曳把手：右邊改寬度、下邊改高度、右下角兩個一起改，按兩下恢復預設。
 * 視窗水平置中、上緣固定：寬度兩邊一起長（游標移 1px 寬度加 2px，邊才會跟著游標），高度只往下長。
 */
function QuickResizeHandle({ axis }: { axis: 'x' | 'y' | 'xy' }) {
  const t = useT()
  const setSize = useAiQuickSize((s) => s.setSize)
  const save = useAiQuickSize((s) => s.save)
  const drag = useRef<{ x: number; y: number; width: number; height: number } | null>(null)
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    // 從畫面上實際的大小開始算（視窗小的時候 max-width／max-height 會讓它比存的數字小）
    const r = e.currentTarget.parentElement?.getBoundingClientRect()
    const s = useAiQuickSize.getState()
    drag.current = { x: e.clientX, y: e.clientY, width: r?.width ?? s.width, height: r?.height ?? s.height }
  }
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current
    if (!d) return
    const s = useAiQuickSize.getState()
    setSize({
      width: axis === 'y' ? s.width : d.width + (e.clientX - d.x) * 2,
      height: axis === 'x' ? s.height : d.height + (e.clientY - d.y),
    })
  }
  const end = () => {
    if (!drag.current) return
    drag.current = null
    save()
  }
  return (
    <div
      role="separator"
      aria-orientation={axis === 'y' ? 'horizontal' : 'vertical'}
      aria-label={t('ai.chat.resizeQuick')}
      title={t('ai.chat.resizeQuick')}
      className={cn('absolute z-10 touch-none transition-colors hover:bg-ring/40 active:bg-ring/60', axis === 'xy' && 'rounded-tl-md', QUICK_HANDLE_CLASS[axis])}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={() => {
        setSize(AI_QUICK_DEFAULT_SIZE)
        save()
      }}
      data-testid={`ai-quick-resize-${axis}`}
    />
  )
}

/** 停靠到側邊：關掉懸浮視窗，在側邊面板的「全域」分頁顯示同一段對話（回答正在跑的話繼續跑）。 */
function dockQuick(slot: ChatSlot) {
  const s = useAiChat.getState()
  const id = currentChatId(s, slot)
  const target = globalSlot(slot.workspace)
  useAiChat.setState((st) => ({
    selected: { ...st.selected, [target.key]: id },
    // 還沒送出的新對話：勾選跟著過去
    draftAttach: id === null ? { ...st.draftAttach, [target.key]: !!st.draftAttach[slot.key] } : st.draftAttach,
  }))
  s.setQuickOpen(false)
  s.setPanelOpen(true, 'global')
}

/**
 * 永久刪除的頁面：打開工作區、檔案樹同步好之後掃一次，頁面對話的頁面不在檔案樹裡就刪（之後檔案樹變了再掃）。
 * 訪客（沒有完整的檔案樹）和同步還沒連上時不掃，免得把看不到的頁面當成被刪掉。
 */
function useChatCleanup(workspace: string, tree: Map<string, TreeNode>) {
  const { host } = useHost()
  const [ready, setReady] = useState(false)
  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let off = () => {}
    void host.getSyncConfig().then((config) => {
      if (!alive) return
      if (treeIsComplete(!!config, null)) return setReady(true)
      off = host.onSyncStatus((s) => {
        clearTimeout(timer)
        // 連上之後等一下（檔案樹的差異送完）
        if (treeIsComplete(true, s)) timer = setTimeout(() => alive && setReady(true), 3000)
        else setReady(false)
      })
    })
    return () => {
      alive = false
      clearTimeout(timer)
      off()
    }
  }, [host, workspace])
  useEffect(() => {
    if (!ready) return
    const timer = setTimeout(() => void purgePageChats(workspace, (id) => tree.has(id) || isSpecialPage(id)).catch((e) => console.warn('[ai] 清理對話失敗', e)), 500)
    return () => clearTimeout(timer)
  }, [ready, workspace, tree])
}

/** 指令面板的「問 AI」「AI 面板」「新的 AI 對話」、面板的快捷鍵（哪裡都能按）；讀進這個工作區的對話。 */
export function AiCommands() {
  const { tree, info, doc } = useWorkspace()
  const current = useNav((s) => s.current)
  const open = useAiChat((s) => s.panelOpen)
  const setPanelOpen = useAiChat((s) => s.setPanelOpen)
  const setQuickOpen = useAiChat((s) => s.setQuickOpen)
  useEffect(() => {
    void loadChats(info.id)
  }, [info.id])
  useSharedSkillsSync(doc)
  useChatCleanup(info.id, tree)
  useCommand('aiPanel', () => setPanelOpen(!open))
  useCommand('aiQuick', () => {
    useNav.setState({ switcherOpen: false, searchOpen: false })
    setQuickOpen(true)
  })
  useCommand('aiNew', () => {
    // 在上次用的分頁開新對話；沒有打開頁面時「頁面」分頁不能用，改到「全域」
    const node = current && current !== TASKS_PAGE ? tree.get(current) : undefined
    const page = node && node.kind !== 'folder' ? node.id : null
    const tab = useAiChat.getState().tab === 'page' && page ? 'page' : 'global'
    setPanelOpen(true, tab)
    newChat(tab === 'page' && page ? pageSlot(info.id, page) : globalSlot(info.id))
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
