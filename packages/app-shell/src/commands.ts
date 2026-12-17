// 指令面板（Ctrl+K）的指令。
//
// 清單（COMMANDS）是固定的：名稱在語系檔的 `commands.items`，有測試檢查每種語言都有。
// 指令要做的事由畫面上本來就有那個功能的元件註冊（useCommand）：設定的按鈕註冊「設定」、筆記頁註冊「切換成分割模式」…
// 所以指令面板只列出現在做得到的事（沒打開筆記就沒有「版本歷史」，只能檢視就沒有「新增筆記」），也不用另外寫一份動作。
//
// 編輯器的動作（插入 `/` 選單的語法、格式、留言）不在這裡：指令面板直接對最後一個有焦點的編輯器做（editorTarget）。
import { EditorView } from '@codemirror/view'
import { useEffect, useRef } from 'react'
import { create } from 'zustand'
import type { ShortcutId } from './shortcuts'

export const COMMAND_GROUPS = ['navigate', 'create', 'page', 'workspace', 'help'] as const
export type CommandGroup = (typeof COMMAND_GROUPS)[number]

/**
 * 指令面板上的分組（照這個順序）：元件註冊的指令，加上編輯器的「編輯」「插入」（放在「頁面」前面），
 * 和打了字之後的「頁面」（前往頁面、全文搜尋）。
 */
export const PALETTE_GROUPS = ['navigate', 'create', 'edit', 'insert', 'page', 'workspace', 'help', 'pages'] as const satisfies readonly string[]
export type PaletteGroup = (typeof PALETTE_GROUPS)[number]

export interface CommandDef {
  id: string
  group: CommandGroup
  /** 英文關鍵字：不管介面是哪個語言都能搜到（跟 `/` 選單一樣）。 */
  keywords: string
  /** 右邊顯示的快捷鍵。 */
  shortcut?: ShortcutId
}

export const COMMANDS = [
  { id: 'back', group: 'navigate', keywords: 'back previous page history return', shortcut: 'back' },
  { id: 'forward', group: 'navigate', keywords: 'forward next page history', shortcut: 'forward' },
  { id: 'switcher', group: 'navigate', keywords: 'quick open switch go to page find title', shortcut: 'switcher' },
  { id: 'search', group: 'navigate', keywords: 'search find full text content ask question lookup query', shortcut: 'search' },
  { id: 'toggleSidebar', group: 'navigate', keywords: 'sidebar collapse expand hide show tree', shortcut: 'toggleSidebar' },
  { id: 'notifications', group: 'navigate', keywords: 'notifications inbox mentions unread' },
  { id: 'findPage', group: 'navigate', keywords: 'find ask question answer search workspace ai lookup query knowledge', shortcut: 'findPage' },
  { id: 'myTasks', group: 'navigate', keywords: 'my tasks assigned todo checklist due' },
  { id: 'review', group: 'navigate', keywords: 'review flashcards cards spaced repetition memory study anki srs dashboard forgetting curve' },
  { id: 'books', group: 'navigate', keywords: 'books bookshelf library ebook epub reader read reading' },
  { id: 'aiQuick', group: 'navigate', keywords: 'ask ai assistant chat llm question quick' },
  { id: 'aiPanel', group: 'navigate', keywords: 'ai assistant chat panel sidebar llm page toggle', shortcut: 'aiPanel' },
  { id: 'aiNew', group: 'navigate', keywords: 'new ai assistant chat conversation llm' },
  { id: 'newNote', group: 'create', keywords: 'new note page create add' },
  { id: 'newDatabase', group: 'create', keywords: 'new database table create add' },
  { id: 'newHtml', group: 'create', keywords: 'new html page sandbox create add' },
  { id: 'newFolder', group: 'create', keywords: 'new folder directory create add' },
  { id: 'findInPage', group: 'page', keywords: 'find in page search text word match next previous highlight', shortcut: 'findInPage' },
  { id: 'modeSource', group: 'page', keywords: 'source mode markdown raw view' },
  { id: 'modeHybrid', group: 'page', keywords: 'hybrid live preview mode view' },
  { id: 'modeSplit', group: 'page', keywords: 'split side by side mode view' },
  { id: 'modePreview', group: 'page', keywords: 'preview read mode view' },
  { id: 'togglePreview', group: 'page', keywords: 'toggle edit preview mode', shortcut: 'togglePreview' },
  { id: 'comments', group: 'page', keywords: 'comments discussion threads panel open' },
  { id: 'history', group: 'page', keywords: 'version history restore diff' },
  { id: 'share', group: 'page', keywords: 'share link invite permission guest' },
  { id: 'renamePage', group: 'page', keywords: 'rename title page' },
  { id: 'copyLink', group: 'page', keywords: 'copy link url' },
  { id: 'openInWindow', group: 'page', keywords: 'open new window tab' },
  { id: 'trashPage', group: 'page', keywords: 'delete trash remove page' },
  { id: 'settings', group: 'workspace', keywords: 'settings preferences display name cursor color about', shortcut: 'settings' },
  { id: 'aiSettings', group: 'workspace', keywords: 'ai llm openai anthropic claude model api key jev settings web search exa tavily searxng deepseek' },
  { id: 'labelSettings', group: 'workspace', keywords: 'labels tags classify classification categories settings' },
  { id: 'sync', group: 'workspace', keywords: 'sync relay server account login' },
  { id: 'themeLight', group: 'workspace', keywords: 'theme light appearance' },
  { id: 'themeDark', group: 'workspace', keywords: 'theme dark appearance night' },
  { id: 'themeSystem', group: 'workspace', keywords: 'theme system auto appearance' },
  { id: 'newWorkspace', group: 'workspace', keywords: 'new workspace create' },
  { id: 'joinWorkspace', group: 'workspace', keywords: 'join workspace relay invite' },
  { id: 'renameWorkspace', group: 'workspace', keywords: 'rename workspace' },
  { id: 'exportWorkspace', group: 'workspace', keywords: 'export backup workspace zip' },
  { id: 'importWorkspace', group: 'workspace', keywords: 'import restore workspace zip' },
  { id: 'github', group: 'workspace', keywords: 'github export git repository sync' },
  { id: 'githubImport', group: 'workspace', keywords: 'github import git repository' },
  { id: 'mirror', group: 'workspace', keywords: 'mirror folder markdown files disk' },
  { id: 'shortcuts', group: 'help', keywords: 'keyboard shortcuts keys help', shortcut: 'shortcuts' },
  { id: 'welcome', group: 'help', keywords: 'getting started welcome help guide tutorial' },
] as const satisfies readonly CommandDef[]

export type CommandId = (typeof COMMANDS)[number]['id']

interface Handler {
  token: symbol
  run: () => void
}

interface CommandsState {
  paletteOpen: boolean
  shortcutsOpen: boolean
  /** 每個指令目前誰註冊了（後掛上的優先，例如資料庫頁面上打開的資料列）。 */
  handlers: Partial<Record<CommandId, Handler[]>>
  setPaletteOpen: (open: boolean) => void
  setShortcutsOpen: (open: boolean) => void
}

export const useCommands = create<CommandsState>((set) => ({
  paletteOpen: false,
  shortcutsOpen: false,
  handlers: {},
  setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
  setShortcutsOpen: (shortcutsOpen) => set({ shortcutsOpen }),
}))

function register(id: CommandId, h: Handler) {
  useCommands.setState((s) => ({ handlers: { ...s.handlers, [id]: [...(s.handlers[id] ?? []), h] } }))
}

function unregister(id: CommandId, token: symbol) {
  useCommands.setState((s) => ({ handlers: { ...s.handlers, [id]: (s.handlers[id] ?? []).filter((h) => h.token !== token) } }))
}

/** 這個指令現在做得到嗎（有元件註冊了）。 */
export const hasCommand = (handlers: CommandsState['handlers'], id: CommandId) => !!handlers[id]?.length

/** 執行指令（最後註冊的那個）；沒人註冊時回傳 false。 */
export function runCommand(id: CommandId): boolean {
  const h = useCommands.getState().handlers[id]?.at(-1)
  if (!h) return false
  h.run()
  return true
}

/**
 * 元件掛著的時候註冊指令。run 是 null / false / undefined 表示現在做不到（不會出現在指令面板）。
 * run 每次 render 都可以是新的函式，不會重新註冊。
 */
export function useCommand(id: CommandId, run: (() => void) | null | false | undefined) {
  const latest = useRef(run)
  latest.current = run
  const enabled = !!run
  useEffect(() => {
    if (!enabled) return
    const token = Symbol(id)
    register(id, { token, run: () => latest.current && latest.current() })
    return () => unregister(id, token)
  }, [id, enabled])
}

// ── 編輯器 ──

let lastEditor: EditorView | null = null
const focused = new WeakSet<EditorView>()

/** 記住最後一個有焦點的編輯器（加在 editor-setup 的 `editing`，所有模式、資料列正文都有）。 */
export const trackEditorFocus = EditorView.domEventHandlers({
  focus: (_e, view) => {
    lastEditor = view
    focused.add(view)
    return false
  },
})

/**
 * 指令面板的編輯動作要對哪個編輯器做：最後有焦點、還在畫面上、可以編輯的那個。
 * 打開頁面後還沒點進編輯器的話，用主畫面上的編輯器，atEnd：先把游標移到最後面（不然會插在最前面）。
 */
export function editorTarget(): { view: EditorView; atEnd: boolean } | null {
  if (lastEditor && lastEditor.dom.isConnected && !lastEditor.state.readOnly) return { view: lastEditor, atEnd: false }
  if (typeof document === 'undefined') return null
  for (const el of document.querySelectorAll<HTMLElement>('[data-region="main"] [data-editor-display] .cm-content')) {
    const view = EditorView.findFromDOM(el)
    if (view && !view.state.readOnly) return { view, atEnd: !focused.has(view) }
  }
  return null
}

// ── 搜尋 ──

export interface Searchable {
  label: string
  /** 英文關鍵字、語法。 */
  keywords: string
}

/**
 * 指令面板的搜尋分數（0 = 不符合）。打的字用空白分開，每一段都要出現在名稱或關鍵字裡（不做模糊比對：
 * 「table」不該找到「收起側欄 toggle sidebar」）。名稱開頭符合 > 名稱裡有 > 關鍵字的字首 > 關鍵字裡有。
 */
export function commandScore(item: Searchable, query: string): number {
  const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return 1
  const label = item.label.toLocaleLowerCase()
  const keywords = item.keywords.toLocaleLowerCase()
  const whole = query.trim().toLocaleLowerCase()
  let score = label.startsWith(whole) ? 4 : label.includes(whole) ? 3 : 0
  for (const w of words) {
    if (label.includes(w)) score += label.startsWith(w) ? 2 : 1.5
    else if (new RegExp(`(^|[^a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(keywords)) score += 1
    else if (keywords.includes(w)) score += 0.5
    else return 0
  }
  return score
}

/** 符合的項目照分數排（同分維持原本的順序）。 */
export function rankCommands<T extends Searchable>(items: readonly T[], query: string): T[] {
  if (!query.trim()) return [...items]
  return items
    .map((item, i) => ({ item, i, score: commandScore(item, query) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map((x) => x.item)
}
