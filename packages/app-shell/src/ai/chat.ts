// AI 對話的狀態和留存。規格見 docs/ai-chat-spec.md。
//
// - 每段對話（Conversation）存在這台裝置的 IndexedDB（`sd-ai-chat`），不同步、不匯出、MCP 讀不到。
//   對話裡有頁面內容，同步出去等於把內容多複製一份給其他成員；對話也是個人的東西。
// - 訊息附的圖片另外存（同一個 IndexedDB 的 `images`），回合上只記 ID 和尺寸：列表把整個工作區的對話讀進記憶體，
//   圖片不跟著讀；要顯示、要送給模型時才讀。對話刪掉時圖片一起刪。
// - 全域對話不屬於任何頁面（側邊面板的「全域」分頁、懸浮視窗）；頁面對話屬於某一頁（「頁面」分頁）。每個工作區各自一份。
// - 空的對話不存；送出問題時寫一次（使用者的回合）、回答結束時再寫一次，串流中不寫。
// - 開多個視窗時共用同一個 IndexedDB，寫入後用 BroadcastChannel 通知其他視窗重讀。同一段對話兩邊同時寫：後寫的蓋掉先寫的。
import type { Host, SyncStatus } from '@share-doc/host-api'
import { t as translate } from '@share-doc/i18n'
import { create } from 'zustand'
import { BOOK_TOOL_ROUNDS, TURN_PAGE_TOOL, turnPageTool, type BookLocation, type BookNav } from './book'
import { chatWithTools, webSearch, type ToolHandler } from './client'
import { READ_PAGE_PARTS, READ_PAGE_TOOL, readEmbedded, systemPrompt, WEB_SEARCH_TOOL, type EmbeddedContext, type PageContext, type ReadPagePart } from './context'
import { blobToBase64, type ChatImageData, type DraftImage } from './images'
import type { ChatMessage, ChatStop, GenerativeTarget, ToolCall } from './protocols'
import { formatSearchResults, type SearchResult, type SearchTarget } from './search'
import { enabledSkills, READ_SKILL_FILE_TOOL, skillTools, USE_SKILL_TOOL, type Skill } from './skills'

/** 使用者的回合送出時附了哪一頁。存標題是因為頁面之後可能改名或刪掉。 */
export interface Attached {
  page: string
  title: string
  kind: PageContext['kind']
  truncated: boolean
  /** 一起附上的嵌入頁面（那一頁裡的 `![[頁面]]`）；沒有就沒有這一項。 */
  embeds?: AttachedEmbed[]
  /** 寫了 `![[…]]` 但沒有附上的目標（找不到、讀不到、太多）。 */
  skipped?: string[]
}

/** 一起附上的一個嵌入頁面。 */
export interface AttachedEmbed {
  title: string
  kind: EmbeddedContext['kind']
  /** 太長，只附了一部分。 */
  truncated: boolean
  /** HTML 頁面：省略了貼在裡面的函式庫或內嵌資料。 */
  omitted: boolean
  /** 只附了摘要（模型需要時用工具讀完整的內容）。 */
  brief?: boolean
}

/** 回答中模型讀了一次嵌入的頁面（`read_page` 工具）。讀到的內容不存。 */
export interface PageRead {
  id: string
  title: string
  /** HTML 頁面只讀了哪一部分；讀全部時沒有這一項。 */
  part?: Exclude<ReadPagePart, 'all'>
  status: 'running' | 'done' | 'error'
}

/** 回合上附的一張圖片：內容在 ChatStore 的圖片那邊（用 `id` 讀）。 */
export interface ChatImageRef {
  id: string
  mime: string
  width: number
  height: number
}

/** 存起來的一張圖片。`conversation` 是它屬於哪一段對話（對話刪掉時一起刪）。 */
export interface StoredImage {
  id: string
  conversation: string
  blob: Blob
}

export interface ChatTurn {
  id: string
  role: 'user' | 'assistant'
  content: string
  /** 只有助理的回合有：`streaming` 還在產生、`stopped` 使用者按了停止（或 App 在回答中被關掉）、`error` 失敗（`error` 是訊息）。 */
  status?: 'streaming' | 'done' | 'stopped' | 'error'
  error?: string
  stop?: ChatStop
  /** 只有使用者的回合有：送出時附上的頁面（沒附就沒有）。 */
  attached?: Attached
  /** 只有使用者的回合有：附的圖片。 */
  images?: ChatImageRef[]
  /** 只有助理的回合有：這次回答讀了哪些嵌入的頁面（模型呼叫 read_page 工具）。 */
  reads?: PageRead[]
  /** 只有助理的回合有：這次回答搜尋了什麼（模型呼叫 web_search 工具）。 */
  searches?: SearchCall[]
  /** 只有助理的回合有：這次回答用了哪些 skill、讀了 skill 的哪些檔案（模型呼叫 use_skill、read_skill_file 工具）。 */
  skills?: SkillUse[]
  /** 只有助理的回合有：這次回答把書翻到哪（模型呼叫 turn_page 工具），照順序。 */
  pages?: PageTurn[]
}

/** 回答中模型翻了一次書。`label` 是翻到的地方（「第 12 頁」「第三章」），翻完才有。 */
export interface PageTurn {
  id: string
  label?: string
  status: 'running' | 'done' | 'error'
}

/** 回答中模型載入了一個 skill（沒有 `path`），或讀了 skill 附帶的一個檔案。內容不存。 */
export interface SkillUse {
  id: string
  skill: string
  path?: string
  status: 'running' | 'done' | 'error'
}

/** 回答中的一次網路搜尋。結果只存標題和網址（畫面上列出來源）；交給模型的內容不存。 */
export interface SearchCall {
  id: string
  query: string
  status: 'running' | 'done' | 'error'
  results?: { title: string; url: string }[]
  error?: string
}

export type ChatScope = 'global' | 'page'

export interface Conversation {
  id: string
  /** 工作區 ID。 */
  workspace: string
  scope: ChatScope
  /** scope 是 page 時：頁面的節點 ID。 */
  page?: string
  /** 第一個問題的前 40 個字；可以在列表裡重新命名。 */
  title: string
  created: number
  /** 最後一個回合的時間；列表照這個排。 */
  updated: number
  turns: ChatTurn[]
  /** 全域對話：送出時要不要附上目前打開的頁面（每段對話記住自己勾了沒）。 */
  attach?: boolean
}

// ── 存取 ───────────────────────────────────────────────────────────

export interface ChatQuery {
  workspace?: string
  scope?: ChatScope
  page?: string
}

/** 對話存在哪裡。App 用 IndexedDB，測試用記憶體。 */
export interface ChatStore {
  /** 符合條件的對話（沒給條件就是全部）。順序不保證。 */
  list(query?: ChatQuery): Promise<Conversation[]>
  get(id: string): Promise<Conversation | undefined>
  put(conversation: Conversation): Promise<void>
  /** 刪掉對話和它的圖片。 */
  delete(id: string): Promise<void>
  /** 刪掉符合條件的對話和它們的圖片（`{}` 是全部），回傳刪了幾段。 */
  deleteWhere(query: ChatQuery): Promise<number>
  putImages(images: readonly StoredImage[]): Promise<void>
  getImage(id: string): Promise<Blob | undefined>
}

export const matchesQuery = (c: Conversation, q: ChatQuery = {}) =>
  (q.workspace === undefined || c.workspace === q.workspace) && (q.scope === undefined || c.scope === q.scope) && (q.page === undefined || c.page === q.page)

const clone = <T>(v: T): T => (typeof structuredClone === 'function' ? structuredClone(v) : (JSON.parse(JSON.stringify(v)) as T))

export function memoryChatStore(): ChatStore {
  const data = new Map<string, Conversation>()
  const images = new Map<string, StoredImage>()
  const dropImages = (conversation: string) => {
    for (const [id, i] of images) if (i.conversation === conversation) images.delete(id)
  }
  return {
    list: async (q) => [...data.values()].filter((c) => matchesQuery(c, q)).map(clone),
    get: async (id) => (data.has(id) ? clone(data.get(id)!) : undefined),
    put: async (c) => void data.set(c.id, clone(c)),
    delete: async (id) => {
      data.delete(id)
      dropImages(id)
    },
    deleteWhere: async (q) => {
      let n = 0
      for (const c of [...data.values()])
        if (matchesQuery(c, q) && data.delete(c.id)) {
          dropImages(c.id)
          n++
        }
      return n
    },
    putImages: async (list) => {
      for (const i of list) images.set(i.id, i)
    },
    getImage: async (id) => images.get(id)?.blob,
  }
}

const DB_NAME = 'sd-ai-chat'
const STORE = 'conversations'
const IMAGES = 'images'

function idbRequest<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })
}

function idbDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })
}

/**
 * 存在 renderer 的 IndexedDB：`conversations`（索引 `workspace`、`[workspace, scope, page]`）
 * 和 `images`（第 2 版加的；索引 `conversation`）。
 */
export function indexedDbChatStore(name = DB_NAME): ChatStore {
  let db: Promise<IDBDatabase> | null = null
  const open = () =>
    (db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(name, 2)
      r.onupgradeneeded = (e) => {
        if (e.oldVersion < 1) {
          const s = r.result.createObjectStore(STORE, { keyPath: 'id' })
          s.createIndex('workspace', 'workspace')
          s.createIndex('scope', ['workspace', 'scope', 'page'])
        }
        if (e.oldVersion < 2) r.result.createObjectStore(IMAGES, { keyPath: 'id' }).createIndex('conversation', 'conversation')
      }
      r.onsuccess = () => {
        // 別的視窗要升級版本時讓出來（下次用到再打開）
        r.result.onversionchange = () => {
          r.result.close()
          db = null
        }
        resolve(r.result)
      }
      r.onerror = () => {
        db = null
        reject(r.error)
      }
    }))
  const list = async (q: ChatQuery = {}) => {
    const s = (await open()).transaction(STORE, 'readonly').objectStore(STORE)
    const all =
      q.workspace !== undefined && q.scope === 'page' && q.page !== undefined
        ? await idbRequest(s.index('scope').getAll([q.workspace, 'page', q.page]) as IDBRequest<Conversation[]>)
        : q.workspace !== undefined
          ? await idbRequest(s.index('workspace').getAll(q.workspace) as IDBRequest<Conversation[]>)
          : await idbRequest(s.getAll() as IDBRequest<Conversation[]>)
    return all.filter((c) => matchesQuery(c, q))
  }
  /** 在同一個交易裡刪掉這些對話和它們的圖片。 */
  const drop = async (ids: readonly string[]) => {
    const tx = (await open()).transaction([STORE, IMAGES], 'readwrite')
    const images = tx.objectStore(IMAGES)
    for (const id of ids) {
      tx.objectStore(STORE).delete(id)
      const keys = images.index('conversation').getAllKeys(id)
      keys.onsuccess = () => {
        for (const k of keys.result) images.delete(k)
      }
    }
    await idbDone(tx)
  }
  return {
    list,
    async get(id) {
      const s = (await open()).transaction(STORE, 'readonly').objectStore(STORE)
      return (await idbRequest(s.get(id) as IDBRequest<Conversation | undefined>)) ?? undefined
    },
    async put(c) {
      const tx = (await open()).transaction(STORE, 'readwrite')
      tx.objectStore(STORE).put(c)
      await idbDone(tx)
    },
    delete: (id) => drop([id]),
    async deleteWhere(q) {
      const ids = (await list(q)).map((c) => c.id)
      if (ids.length) await drop(ids)
      return ids.length
    },
    async putImages(list) {
      if (!list.length) return
      const tx = (await open()).transaction(IMAGES, 'readwrite')
      for (const i of list) tx.objectStore(IMAGES).put(i)
      await idbDone(tx)
    },
    async getImage(id) {
      const s = (await open()).transaction(IMAGES, 'readonly').objectStore(IMAGES)
      return (await idbRequest(s.get(id) as IDBRequest<StoredImage | undefined>))?.blob
    },
  }
}

let store: ChatStore = typeof indexedDB !== 'undefined' ? indexedDbChatStore() : memoryChatStore()

/** 換掉存取的地方（測試用）。記憶體裡的狀態一起清空。 */
export function setChatStore(next: ChatStore) {
  store = next
  for (const c of controllers.values()) c.abort()
  controllers.clear()
  for (const p of pendingDeletes.values()) clearTimeout(p.timer)
  pendingDeletes.clear()
  recentImages.clear()
  useAiChat.setState({ convs: {}, loaded: {}, busy: {}, selected: {}, draftAttach: {} })
}

/** 這個視窗剛送出的圖片（不用馬上再從儲存讀一次；儲存失敗時這次開著還看得到）。 */
const recentImages = new Map<string, Blob>()
const RECENT_IMAGES = 40

/** 讀一張圖片的內容（對話被刪掉、儲存被清掉時是 undefined）。 */
export async function chatImage(id: string): Promise<Blob | undefined> {
  const recent = recentImages.get(id)
  if (recent) return recent
  try {
    return await store.getImage(id)
  } catch (e) {
    console.warn('[ai] 讀取圖片失敗', e)
    return undefined
  }
}

// ── 跨視窗通知 ──────────────────────────────────────────────────────

type ChatMessageEvent = { workspace: string } | { all: true }
const channel: BroadcastChannel | null = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(DB_NAME) : null
const notify = (m: ChatMessageEvent) => channel?.postMessage(m)
channel?.addEventListener('message', (e: MessageEvent<ChatMessageEvent>) => {
  const loaded = useAiChat.getState().loaded
  const targets = 'all' in e.data ? Object.keys(loaded) : [e.data.workspace]
  for (const ws of targets) if (loaded[ws]) void loadChats(ws)
})

// ── 狀態 ───────────────────────────────────────────────────────────

/**
 * 「目前顯示哪一段對話」的位置：側邊面板的全域分頁、頁面分頁的每一頁、懸浮視窗。每個工作區各自一份。
 * `selected[slot]` 是對話 ID；`null` 是空的新對話；沒有值是預設（面板：最近更新的那一段；懸浮視窗：新對話）。
 */
export interface ChatSlot {
  key: string
  workspace: string
  scope: ChatScope
  page?: string
}

export const globalSlot = (workspace: string): ChatSlot => ({ key: `global:${workspace}`, workspace, scope: 'global' })
export const pageSlot = (workspace: string, page: string): ChatSlot => ({ key: `page:${workspace}:${page}`, workspace, scope: 'page', page })
export const quickSlot = (workspace: string): ChatSlot => ({ key: `quick:${workspace}`, workspace, scope: 'global' })

const PANEL_KEY = 'sd:ai-panel'
const TAB_KEY = 'sd:ai-tab'
/** 懸浮視窗關掉後多久內再打開，回到剛剛那一段（不小心按 Esc 關掉不用重找）。 */
export const QUICK_RESUME_MS = 2 * 60_000

interface ChatState {
  /** 側邊面板開著嗎（記在這台裝置）。 */
  panelOpen: boolean
  /** 側邊面板上次用的分頁（記在這台裝置）。 */
  tab: ChatScope
  quickOpen: boolean
  /** 打開懸浮視窗時預先填入的字（從快速切換按第二次過來時，帶著在那邊打的字）。 */
  quickSeed: string | null
  /** 讀進來的對話（ID → 對話），包括還在回答的。 */
  convs: Record<string, Conversation>
  /** 哪些工作區的對話讀進來了。 */
  loaded: Record<string, boolean>
  /** 正在回答的對話（ID）。 */
  busy: Record<string, boolean>
  selected: Record<string, string | null>
  /** 還沒送出的新對話勾了「附上目前頁面」沒（slot → 勾了沒）。 */
  draftAttach: Record<string, boolean>
  setPanelOpen(open: boolean, tab?: ChatScope): void
  setTab(tab: ChatScope): void
  setQuickOpen(open: boolean, seed?: string | null): void
}

const local = typeof localStorage !== 'undefined' ? localStorage : null
let quickClosedAt = 0

export const useAiChat = create<ChatState>((set, get) => ({
  panelOpen: local?.getItem(PANEL_KEY) === '1',
  tab: local?.getItem(TAB_KEY) === 'global' ? 'global' : 'page',
  quickOpen: false,
  quickSeed: null,
  convs: {},
  loaded: {},
  busy: {},
  selected: {},
  draftAttach: {},
  setPanelOpen(panelOpen, tab) {
    if (panelOpen) local?.setItem(PANEL_KEY, '1')
    else local?.removeItem(PANEL_KEY)
    set({ panelOpen })
    if (tab) get().setTab(tab)
  },
  setTab(tab) {
    local?.setItem(TAB_KEY, tab)
    set({ tab })
  },
  setQuickOpen(quickOpen, seed = null) {
    const s = get()
    if (quickOpen === s.quickOpen) {
      if (quickOpen && seed) set({ quickSeed: seed })
      return
    }
    if (!quickOpen) {
      quickClosedAt = Date.now()
      set({ quickOpen, quickSeed: null })
      return
    }
    // 每次打開是空的新對話；剛關掉（2 分鐘內）再打開回到剛剛那一段
    const resume = Date.now() - quickClosedAt < QUICK_RESUME_MS
    if (resume) set({ quickOpen, quickSeed: seed })
    else {
      const selected = Object.fromEntries(Object.entries(s.selected).filter(([k]) => !k.startsWith('quick:')))
      const draftAttach = Object.fromEntries(Object.entries(s.draftAttach).filter(([k]) => !k.startsWith('quick:')))
      set({ quickOpen, quickSeed: seed, selected, draftAttach })
    }
  },
}))

let seq = 0
const newId = (prefix: string) => `${prefix}${Date.now().toString(36)}${(++seq).toString(36)}${Math.random().toString(36).slice(2, 6)}`

/** 標題：第一個問題的前 40 個字（換行變空白）。 */
export function titleOf(text: string): string {
  return Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, 40).join('')
}

/** 讀進來的對話：回答到一半 App 被關掉的回合當成已停止（存下來的文字保留）。 */
export function normalizeLoaded(c: Conversation): Conversation {
  if (!c.turns.some((t) => t.status === 'streaming')) return c
  return { ...c, turns: c.turns.map((t) => (t.status === 'streaming' ? { ...t, status: 'stopped' } : t)) }
}

/** 這個範圍的對話，最近更新的在前面。 */
export function conversationsIn(convs: Record<string, Conversation>, q: ChatQuery): Conversation[] {
  return Object.values(convs)
    .filter((c) => matchesQuery(c, q) && !pendingDeletes.has(c.id))
    .sort((a, b) => b.updated - a.updated || b.created - a.created)
}

const slotQuery = (slot: ChatSlot): ChatQuery => ({ workspace: slot.workspace, scope: slot.scope, ...(slot.scope === 'page' ? { page: slot.page } : {}) })

/** 這個位置目前顯示的對話 ID（null 是空的新對話）。 */
export function currentChatId(s: Pick<ChatState, 'convs' | 'selected' | 'busy'>, slot: ChatSlot): string | null {
  const id = s.selected[slot.key]
  if (id === null) return null
  // 選的那一段還在（或還在回答）：就是它。被刪掉了（例如另一個視窗刪的）：回到預設
  if (id !== undefined && ((s.convs[id] && !pendingDeletes.has(id)) || s.busy[id])) return id
  if (slot.key.startsWith('quick:')) return null
  return conversationsIn(s.convs, slotQuery(slot))[0]?.id ?? null
}

/** 讀進這個工作區的對話（重讀時，這個視窗正在回答的對話以記憶體裡的為準）。 */
export async function loadChats(workspace: string): Promise<void> {
  let list: Conversation[]
  try {
    list = await store.list({ workspace })
  } catch (e) {
    console.warn('[ai] 讀取對話失敗', e)
    list = []
  }
  useAiChat.setState((s) => {
    const convs: Record<string, Conversation> = {}
    for (const [id, c] of Object.entries(s.convs)) if (c.workspace !== workspace || s.busy[id]) convs[id] = c
    for (const c of list) if (!s.busy[c.id] && !pendingDeletes.has(c.id)) convs[c.id] = normalizeLoaded(c)
    return { convs, loaded: { ...s.loaded, [workspace]: true } }
  })
}

const save = async (id: string) => {
  const c = useAiChat.getState().convs[id]
  if (!c || pendingDeletes.has(id)) return
  try {
    await store.put(c)
    notify({ workspace: c.workspace })
  } catch (e) {
    console.warn('[ai] 儲存對話失敗', e)
  }
}

const patchConv = (id: string, f: (c: Conversation) => Conversation) =>
  useAiChat.setState((s) => (s.convs[id] ? { convs: { ...s.convs, [id]: f(s.convs[id]) } } : {}))

const patchTurn = (id: string, turnId: string, f: (t: ChatTurn) => ChatTurn) =>
  patchConv(id, (c) => ({ ...c, turns: c.turns.map((t) => (t.id === turnId ? f(t) : t)) }))

/** 要送給模型的歷史：有內容的回合（失敗、被清空的助理回合不送）。之前的回答搜尋過什麼不送（回答裡已經引用了來源）。圖片另外補（`historyWithImages`）。 */
export function historyOf(turns: readonly ChatTurn[]): (ChatMessage & { role: 'user' | 'assistant' })[] {
  return turns.filter((t) => t.content.trim()).map((t) => ({ role: t.role, content: t.content }))
}

/**
 * 要送給模型的歷史，使用者回合附的圖片一起帶上（每一輪都重送：模型不記得之前看過的圖）。
 * 讀不到的圖片略過；只有圖片、圖片又都讀不到的回合不送。
 */
export async function historyWithImages(turns: readonly ChatTurn[], load: (id: string) => Promise<Blob | undefined> = chatImage): Promise<ChatMessage[]> {
  const out: ChatMessage[] = []
  for (const t of turns) {
    const images: ChatImageData[] = []
    if (t.role === 'user')
      for (const ref of t.images ?? []) {
        const blob = await load(ref.id)
        if (blob) images.push({ mime: ref.mime, data: await blobToBase64(blob) })
      }
    if (!t.content.trim() && !images.length) continue
    out.push(t.role === 'user' && images.length ? { role: 'user', content: t.content, images } : { role: t.role, content: t.content })
  }
  return out
}

const today = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** `web_search` 工具：用設定的搜尋引擎搜尋。`onResults` 拿到每次搜尋的結果（畫面上列出來源）。 */
export function webSearchTool(host: Host, target: SearchTarget, onResults?: (callId: string, results: SearchResult[]) => void): ToolHandler {
  return {
    def: {
      name: WEB_SEARCH_TOOL,
      description: 'Search the web. Returns the top results with title, URL, date and a relevant excerpt.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'The search query (keywords or a short question).' } },
        required: ['query'],
      },
    },
    run: async (input, { call }) => {
      const query = typeof input.query === 'string' ? input.query : ''
      const results = await webSearch(host, target, query)
      onResults?.(call.id, results)
      return formatSearchResults(query, results)
    },
  }
}

/**
 * `read_page` 工具：讀這一輪只附了摘要的嵌入頁面。內容是送出時已經讀好的（`page`），不會再去讀別的頁面；
 * 結果只在這次回答裡交給模型，不存進對話（下一輪要用就再讀一次）。
 */
export function readPageTool(page: PageContext): ToolHandler {
  const titles = (page.embeds ?? []).map((e) => e.title)
  return {
    def: {
      name: READ_PAGE_TOOL,
      description:
        'Read the content of a page embedded in the attached page (only its summary is included in the conversation). Returns up to 30000 characters per call. For HTML pages, read only the part you need when possible.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: `Title of the embedded page, exactly as in its <embedded> tag. One of: ${titles.map((x) => JSON.stringify(x)).join(', ')}` },
          part: { type: 'string', enum: [...READ_PAGE_PARTS], description: 'HTML pages only: "styles" (CSS), "scripts" (JavaScript), "markup" (HTML without scripts and styles) or "all" (default).' },
          offset: { type: 'number', description: 'Character offset to start from, to continue a long page (default 0).' },
        },
        required: ['title'],
      },
    },
    run: async (input) => readEmbedded(page, input).text,
  }
}

/** 要附上的頁面：內容和頁面的節點 ID。附的是開著的書時，`book` 是閱讀器的翻頁介面（模型可以翻頁）。 */
export type AttachedPage = PageContext & { id: string; book?: BookNav }

export interface SendOptions {
  host: Host
  target: GenerativeTarget
  /** 送出的當下才讀要附上的頁面（最新的內容）；不附就不給或回傳 null。 */
  page?: () => Promise<AttachedPage | null> | AttachedPage | null
  /** 可以搜尋網路時的搜尋引擎（模型自己決定要不要搜）；沒給就不提供工具。 */
  search?: SearchTarget | null
  /** 這則訊息附的圖片（已經縮好）。有圖片時文字可以是空的。 */
  images?: readonly DraftImage[]
  /** 裝在這台裝置的 skill（只有開著的會交給模型，模型自己決定要不要用）。 */
  skills?: readonly Skill[]
  /** 讀 skill 附帶的檔案（測試用；沒給就從存 skill 的地方讀）。 */
  readSkillFile?: (id: string, path: string) => Promise<string | undefined>
}

const controllers = new Map<string, AbortController>()

/**
 * 在這個位置目前的對話送出一則訊息（目前是空的新對話就建一段），回答串流進同一段對話。
 * 這段對話還在回答時不送（回傳 false）。不會丟出錯誤：失敗記在助理的那一回合上。
 */
export async function sendChat(slot: ChatSlot, text: string, opts: SendOptions): Promise<boolean> {
  const content = text.trim()
  const state = useAiChat.getState()
  const existing = currentChatId(state, slot)
  const drafts = opts.images ?? []
  if ((!content && !drafts.length) || (existing && state.busy[existing])) return false
  const id = existing ?? newId('c')
  const now = Date.now()
  const stored: StoredImage[] = drafts.map((d) => ({ id: newId('i'), conversation: id, blob: d.blob }))
  const refs: ChatImageRef[] = drafts.map((d, i) => ({ id: stored[i]!.id, mime: d.mime, width: d.width, height: d.height }))
  for (const s of stored) recentImages.set(s.id, s.blob)
  for (const k of [...recentImages.keys()].slice(0, Math.max(0, recentImages.size - RECENT_IMAGES))) recentImages.delete(k)
  const user: ChatTurn = { id: newId('t'), role: 'user', content, ...(refs.length ? { images: refs } : {}) }
  const reply: ChatTurn = { id: newId('t'), role: 'assistant', content: '', status: 'streaming' }
  const before = (existing && state.convs[existing]?.turns) || []
  const ctrl = new AbortController()
  controllers.set(id, ctrl)
  useAiChat.setState((s) => {
    const prev = s.convs[id]
    const conv: Conversation = prev
      ? { ...prev, updated: now, turns: [...prev.turns, user, reply] }
      : {
          id,
          workspace: slot.workspace,
          scope: slot.scope,
          ...(slot.scope === 'page' ? { page: slot.page } : {}),
          title: titleOf(content) || translate('ai.chat.imageTitle'),
          created: now,
          updated: now,
          turns: [user, reply],
          ...(slot.scope === 'global' ? { attach: !!s.draftAttach[slot.key] } : {}),
        }
    const { [slot.key]: _draft, ...draftAttach } = s.draftAttach
    return {
      convs: { ...s.convs, [id]: conv },
      busy: { ...s.busy, [id]: true },
      selected: { ...s.selected, [slot.key]: id },
      draftAttach: prev ? s.draftAttach : draftAttach,
    }
  })
  try {
    let page: AttachedPage | null = null
    try {
      page = (await opts.page?.()) ?? null
    } finally {
      if (page) {
        const attached: Attached = {
          page: page.id,
          title: page.title,
          kind: page.kind,
          truncated: page.truncated,
          ...(page.embeds?.length ? { embeds: page.embeds.map((e) => ({ title: e.title, kind: e.kind, truncated: e.truncated, omitted: !!e.omitted, ...(e.full !== undefined ? { brief: true } : {}) })) } : {}),
          ...(page.skipped?.length ? { skipped: page.skipped.map((x) => x.target) } : {}),
        }
        patchTurn(id, user.id, (t) => ({ ...t, attached }))
      }
      // 使用者的回合先存起來（回答中 App 被關掉，下次還看得到問了什麼）
      await save(id)
    }
    if (stored.length) await store.putImages(stored)
    const messages = await historyWithImages([...before, user])
    const search = opts.search ?? null
    const found = new Map<string, SearchResult[]>()
    // 嵌入的頁面只附了摘要時，模型可以自己讀完整的內容
    const reader = page?.embeds?.some((e) => e.full !== undefined) ? [readPageTool(page)] : []
    const skills = enabledSkills(opts.skills ?? [])
    const skillHandlers = skillTools(skills, opts.readSkillFile)
    const book = page?.book ?? null
    const turned = new Map<string, BookLocation>()
    const bookHandlers = book ? [turnPageTool(book, (callId, at) => turned.set(callId, at))] : []
    const tools = [...reader, ...skillHandlers, ...bookHandlers, ...(search ? [webSearchTool(opts.host, search, (callId, results) => found.set(callId, results))] : [])]
    let called = false
    const onTool = (call: ToolCall, result?: { content: string; isError: boolean }) => {
      called = true
      if (call.name === READ_PAGE_TOOL) {
        const title = typeof call.input.title === 'string' ? call.input.title : ''
        const part = READ_PAGE_PARTS.find((p) => p !== 'all' && p === call.input.part) as PageRead['part']
        patchTurn(id, reply.id, (t) => {
          const list = t.reads ?? []
          if (!result) return { ...t, reads: [...list, { id: call.id, title, ...(part ? { part } : {}), status: 'running' }] }
          return { ...t, reads: list.map((x) => (x.id === call.id ? { ...x, status: result.isError ? 'error' : 'done' } : x)) }
        })
        return
      }
      if (call.name === USE_SKILL_TOOL || call.name === READ_SKILL_FILE_TOOL) {
        const skill = String((call.name === USE_SKILL_TOOL ? call.input.name : call.input.skill) ?? '')
        const path = call.name === READ_SKILL_FILE_TOOL && typeof call.input.path === 'string' ? call.input.path : undefined
        patchTurn(id, reply.id, (t) => {
          const list = t.skills ?? []
          if (!result) return { ...t, skills: [...list, { id: call.id, skill, ...(path !== undefined ? { path } : {}), status: 'running' }] }
          return { ...t, skills: list.map((x) => (x.id === call.id ? { ...x, status: result.isError ? 'error' : 'done' } : x)) }
        })
        return
      }
      if (call.name === TURN_PAGE_TOOL) {
        patchTurn(id, reply.id, (t) => {
          const list = t.pages ?? []
          if (!result) return { ...t, pages: [...list, { id: call.id, status: 'running' }] }
          const label = turned.get(call.id)?.label
          return { ...t, pages: list.map((x) => (x.id === call.id ? { ...x, ...(label ? { label } : {}), status: result.isError ? 'error' : 'done' } : x)) }
        })
        return
      }
      if (call.name !== WEB_SEARCH_TOOL) return
      const query = typeof call.input.query === 'string' ? call.input.query : ''
      patchTurn(id, reply.id, (t) => {
        const list = t.searches ?? []
        if (!result) return { ...t, searches: [...list, { id: call.id, query, status: 'running' }] }
        const done: SearchCall = result.isError
          ? { id: call.id, query, status: 'error', error: result.content.replace(/^Error: /, '') }
          : { id: call.id, query, status: 'done', results: (found.get(call.id) ?? []).map((x) => ({ title: x.title, url: x.url })) }
        return { ...t, searches: list.map((x) => (x.id === call.id ? done : x)) }
      })
    }
    // 系統提示在送出前組好（書現在在哪寫在裡面；回答中翻了頁，提示裡的「使用者在第幾頁」還是送出時的位置）
    const prompt = (withTools: boolean) => systemPrompt(page, { ...(search ? { search: { today: today() } } : {}), ...(withTools ? { skills, book } : {}) })
    const prompts = { tools: prompt(true), plain: prompt(false) }
    let wrote = false
    const onText = (delta: string) => {
      wrote = true
      patchTurn(id, reply.id, (t) => ({ ...t, content: t.content + delta }))
    }
    const ask = (list: ToolHandler[], withTools: boolean) =>
      chatWithTools(opts.host, opts.target, { system: withTools ? prompts.tools : prompts.plain, messages }, list, onText, onTool, ctrl.signal, book && withTools ? BOOK_TOOL_ROUNDS : undefined)
    const r = await ask(tools, true).catch((e: unknown) => {
      // 有些伺服器、模型不接受工具（自架的小模型常見）：只多帶了讀頁面、skill、翻頁的工具就失敗時，不帶工具再問一次，
      // 模型照摘要回答（系統提示會要它告訴使用者可以改成附完整內容），skill 和翻頁這次就不用（系統提示裡也不提）
      if ((!reader.length && !skillHandlers.length && !bookHandlers.length) || search || wrote || called || ctrl.signal.aborted) throw e
      return ask([], false)
    })
    patchTurn(id, reply.id, (t) => ({ ...t, status: r.aborted ? 'stopped' : 'done', stop: r.stop }))
  } catch (e) {
    patchTurn(id, reply.id, (t) => ({ ...t, status: ctrl.signal.aborted ? 'stopped' : 'error', ...(ctrl.signal.aborted ? {} : { error: e instanceof Error ? e.message : String(e) }) }))
  } finally {
    if (controllers.get(id) === ctrl) controllers.delete(id)
    useAiChat.setState((s) => ({ busy: { ...s.busy, [id]: false } }))
    // 回答期間被刪掉又復原的話，那一回合的狀態沒更新到：當成已停止
    patchConv(id, (c) => ({ ...normalizeLoaded(c), updated: Date.now() }))
    await save(id)
  }
  return true
}

/** 停止這段對話正在產生的回答（已經收到的文字保留）。 */
export function stopChat(id: string) {
  controllers.get(id)?.abort()
}

/** 選這個位置要顯示的對話（null 是空的新對話）。 */
export function selectChat(slot: ChatSlot, id: string | null) {
  useAiChat.setState((s) => ({ selected: { ...s.selected, [slot.key]: id } }))
}

/** 這個位置回到預設（最近更新的那一段）。 */
export function resetSlot(slot: ChatSlot) {
  useAiChat.setState((s) => {
    if (!(slot.key in s.selected)) return {}
    const { [slot.key]: _gone, ...selected } = s.selected
    return { selected }
  })
}

/** 新對話：在這個位置開一段空的（目前這一段本來就是空的就不做事）。原本那一段留在列表裡。 */
export function newChat(slot: ChatSlot) {
  if (currentChatId(useAiChat.getState(), slot) === null) return
  useAiChat.setState((s) => {
    const { [slot.key]: _draft, ...draftAttach } = s.draftAttach
    return { selected: { ...s.selected, [slot.key]: null }, draftAttach }
  })
}

/** 全域對話的「附上目前頁面」：已經有的對話記在對話上，還沒送出的新對話記在位置上。 */
export function setAttach(slot: ChatSlot, value: boolean) {
  const id = currentChatId(useAiChat.getState(), slot)
  if (id === null) {
    useAiChat.setState((s) => ({ draftAttach: { ...s.draftAttach, [slot.key]: value } }))
    return
  }
  patchConv(id, (c) => ({ ...c, attach: value }))
  void save(id)
}

export function attachOf(s: Pick<ChatState, 'convs' | 'selected' | 'busy' | 'draftAttach'>, slot: ChatSlot): boolean {
  const id = currentChatId(s, slot)
  return id === null ? !!s.draftAttach[slot.key] : !!s.convs[id]?.attach
}

export function renameChat(id: string, title: string) {
  const name = title.replace(/\s+/g, ' ').trim()
  if (!name) return
  patchConv(id, (c) => ({ ...c, title: name }))
  void save(id)
}

const pendingDeletes = new Map<string, { conv: Conversation; timer: ReturnType<typeof setTimeout> }>()

/** 刪除可以復原的時間。 */
export const UNDO_MS = 5000

const commitDelete = async (id: string) => {
  const p = pendingDeletes.get(id)
  if (!p) return
  clearTimeout(p.timer)
  pendingDeletes.delete(id)
  try {
    await store.delete(id)
    notify({ workspace: p.conv.workspace })
  } catch (e) {
    console.warn('[ai] 刪除對話失敗', e)
  }
}

/**
 * 刪除一段對話：馬上從列表消失（還在回答的話先停止），5 秒內可以復原，時間到才真的從儲存刪掉。
 * 回傳復原的函式（時間過了就沒有作用，回傳 false）。
 */
export function deleteChat(id: string): () => boolean {
  const conv = useAiChat.getState().convs[id]
  if (!conv) return () => false
  stopChat(id)
  const timer = setTimeout(() => void commitDelete(id), UNDO_MS)
  pendingDeletes.set(id, { conv, timer })
  useAiChat.setState((s) => {
    const { [id]: _gone, ...convs } = s.convs
    return { convs }
  })
  return () => {
    const p = pendingDeletes.get(id)
    if (!p) return false
    clearTimeout(p.timer)
    pendingDeletes.delete(id)
    // 刪掉時正在回答的話，那一回合已經停了
    useAiChat.setState((s) => ({ convs: { ...s.convs, [id]: s.convs[id] ?? (s.busy[id] ? p.conv : normalizeLoaded(p.conv)) } }))
    // 停止的那一刻之後的狀態（回答的最後一段）也存起來
    void save(id)
    return true
  }
}

/** 現在就刪掉等著復原的對話（關掉視窗時）。 */
export async function flushDeletes() {
  await Promise.all([...pendingDeletes.keys()].map(commitDelete))
}

if (typeof addEventListener === 'function') addEventListener('pagehide', () => void flushDeletes())

const dropFromState = (match: (c: Conversation) => boolean) =>
  useAiChat.setState((s) => {
    const convs: Record<string, Conversation> = {}
    for (const [id, c] of Object.entries(s.convs)) {
      if (match(c)) stopChat(id)
      else convs[id] = c
    }
    return { convs }
  })

/** 刪掉這個工作區所有的對話（離開工作區並刪除本機資料、刪除工作區）。 */
export async function deleteWorkspaceChats(workspace: string): Promise<number> {
  for (const [id, p] of pendingDeletes) if (p.conv.workspace === workspace) (clearTimeout(p.timer), pendingDeletes.delete(id))
  dropFromState((c) => c.workspace === workspace)
  const n = await store.deleteWhere({ workspace })
  notify({ workspace })
  return n
}

/** 刪掉這台裝置所有的對話（設定裡的「刪除全部對話」）。 */
export async function deleteAllChats(): Promise<number> {
  for (const p of pendingDeletes.values()) clearTimeout(p.timer)
  pendingDeletes.clear()
  dropFromState(() => true)
  useAiChat.setState({ selected: {}, draftAttach: {} })
  const n = await store.deleteWhere({})
  notify({ all: true })
  return n
}

/** 這台裝置存了幾段對話。 */
export async function chatCount(): Promise<number> {
  return (await store.list()).filter((c) => !pendingDeletes.has(c.id)).length
}

/**
 * 檔案樹是不是完整的（可以拿來判斷頁面被永久刪除了）：沒有同步的工作區一定是；有同步的要連上而且不是訪客
 * （訪客只有分享給自己的頁面，沒有完整的檔案樹）。
 */
export function treeIsComplete(synced: boolean, status: Pick<SyncStatus, 'state' | 'guest'> | null): boolean {
  if (!synced) return true
  return !!status && status.state === 'online' && !status.guest
}

/**
 * 永久刪除的頁面：它的頁面對話刪掉。`exists` 是「這一頁還在檔案樹裡（包括垃圾桶）」。
 * 呼叫的人要確定檔案樹是完整的（不是訪客、同步連上了）。回傳刪了幾段。
 */
export async function purgePageChats(workspace: string, exists: (page: string) => boolean): Promise<number> {
  const gone = (c: Conversation) => c.workspace === workspace && c.scope === 'page' && !!c.page && !exists(c.page)
  const stored = (await store.list({ workspace, scope: 'page' })).filter(gone)
  const inMemory = Object.values(useAiChat.getState().convs).filter(gone)
  if (!stored.length && !inMemory.length) return 0
  dropFromState(gone)
  for (const c of stored) await store.delete(c.id)
  notify({ workspace })
  return new Set([...stored, ...inMemory].map((c) => c.id)).size
}
