// 快捷鍵只寫在這一張表：處理按鍵的地方（matchShortcut）、按鈕的提示、指令面板和快捷鍵總覽（按 ?）都從這裡讀，
// 不會改了按鍵卻忘了改說明。編輯器的格式快捷鍵在 editor 套件的 FORMAT_KEYS（CodeMirror 的 keymap 也用那張表）。
//
// 按鍵用 CodeMirror 的寫法：`Mod-Shift-f`（Mod 在 macOS 是 ⌘，其他是 Ctrl）。滑鼠用 `Click`、`MiddleClick`；
// typed: true 是要打的字（`/`、`[[`），不是按鍵組合。
import { FORMAT_KEYS, FORMAT_MARKS, type FormatMark } from '@share-doc/editor'

export const SHORTCUT_GROUPS = ['general', 'editing', 'format', 'tree', 'comments', 'gif'] as const
export type ShortcutGroup = (typeof SHORTCUT_GROUPS)[number]

export interface Shortcut {
  group: ShortcutGroup
  keys: readonly string[]
  typed?: boolean
  /** 同一組鍵連按幾次（第一次是別的快捷鍵，例如 Mod-p 第一次是快速切換、第二次是問 AI）。 */
  repeat?: number
  /** 焦點在編輯器裡時這組鍵是別的快捷鍵（Mod-b 在編輯器裡是粗體），不在編輯器裡才有效。 */
  outsideEditor?: boolean
}

const BASE = {
  palette: { group: 'general', keys: ['Mod-k'] },
  shortcuts: { group: 'general', keys: ['?'] },
  switcher: { group: 'general', keys: ['Mod-p', 'Mod-o'] },
  // 快速切換開著時再按一次同一組鍵（處理在 QuickSwitcher）
  aiQuick: { group: 'general', keys: ['Mod-p'], repeat: 2 },
  aiPanel: { group: 'general', keys: ['Mod-j', 'Mod-Shift-b'] },
  settings: { group: 'general', keys: ['Mod-,'] },
  findInPage: { group: 'general', keys: ['Mod-f'] },
  search: { group: 'general', keys: ['Mod-Shift-f'] },
  // 尋找視窗開著時再按一次同一組鍵（處理在 SearchDialog）
  findPage: { group: 'general', keys: ['Mod-Shift-f'], repeat: 2 },
  toggleSidebar: { group: 'general', keys: ['Mod-\\'] },
  // 編輯器裡 Mod-b 是粗體（FORMAT_KEYS），所以只在編輯器外有效（處理在 Sidebar）
  toggleSidebarOutside: { group: 'general', keys: ['Mod-b'], outsideEditor: true },
  togglePreview: { group: 'general', keys: ['Mod-e'] },
  // macOS 的編輯器裡 ⌥←／⌥→ 是一次移動一個字，所以那裡只在編輯器外有效（處理在 Sidebar）
  back: { group: 'general', keys: ['Alt-ArrowLeft'] },
  forward: { group: 'general', keys: ['Alt-ArrowRight'] },
  slash: { group: 'editing', keys: ['/'], typed: true },
  wikilink: { group: 'editing', keys: ['[['], typed: true },
  embed: { group: 'editing', keys: ['![['], typed: true },
  nextField: { group: 'editing', keys: ['Tab'] },
  comment: { group: 'editing', keys: ['Mod-Alt-m'] },
  openLink: { group: 'editing', keys: ['Mod-Click'] },
  undo: { group: 'editing', keys: ['Mod-z'] },
  redo: { group: 'editing', keys: ['Mod-Shift-z', 'Mod-y'] },
  renameNode: { group: 'tree', keys: ['F2'] },
  openInWindow: { group: 'tree', keys: ['Mod-Click', 'MiddleClick'] },
  sendComment: { group: 'comments', keys: ['Mod-Enter'] },
  gifPlay: { group: 'gif', keys: ['Space'] },
  gifStep: { group: 'gif', keys: ['ArrowLeft', 'ArrowRight'] },
} as const satisfies Record<string, Shortcut>

export type ShortcutId = keyof typeof BASE | FormatMark

const FORMAT = {} as Record<FormatMark, Shortcut>
for (const m of FORMAT_MARKS) FORMAT[m] = { group: 'format', keys: [FORMAT_KEYS[m]] }

/** 所有快捷鍵（照總覽裡的順序）。格式的快捷鍵直接用編輯器的 FORMAT_KEYS。 */
export const SHORTCUTS: Record<ShortcutId, Shortcut> = { ...BASE, ...FORMAT }

export const isMac = () => typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent)

/** 滑鼠、空白鍵在畫面上的名稱（跟著介面語言）。 */
export interface KeyNames {
  click: string
  middleClick: string
  space: string
}
const ENGLISH: KeyNames = { click: 'Click', middleClick: 'Middle-click', space: 'Space' }

const SYMBOLS: Record<string, string> = { ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓' }

/** 一組按鍵拆成畫面上的每一顆鍵：`Mod-Shift-f` → Ctrl、Shift、F（macOS：⌘、⇧、F）。 */
export function keyParts(key: string, mac = isMac(), names: KeyNames = ENGLISH): string[] {
  // 最後一段是鍵本身；`Mod-\` 拆開是 ['Mod', '\']
  const parts = key.split('-')
  const name = parts.pop()!
  const mods = parts.map((m) => (m === 'Mod' ? (mac ? '⌘' : 'Ctrl') : m === 'Shift' ? (mac ? '⇧' : 'Shift') : m === 'Alt' ? (mac ? '⌥' : 'Alt') : m === 'Ctrl' ? (mac ? '⌃' : 'Ctrl') : m))
  const main =
    name === 'Click' ? names.click
    : name === 'MiddleClick' ? names.middleClick
    : name === 'Space' ? names.space
    : name === 'Enter' && mac ? '↩'
    : (SYMBOLS[name] ?? (name.length === 1 ? name.toUpperCase() : name))
  return [...mods, main]
}

/** 寫在文字裡的樣子（按鈕提示）：`Ctrl+Shift+F`；macOS 照慣例連在一起：`⌘⇧F`。 */
export function formatKey(key: string, mac = isMac(), names?: KeyNames): string {
  return keyParts(key, mac, names).join(mac ? '' : '+')
}

/** 某個快捷鍵的第一組按鍵，寫成文字。 */
export const shortcutText = (id: ShortcutId, mac = isMac()) => formatKey(SHORTCUTS[id].keys[0]!, mac)

/**
 * 鍵盤事件是不是這組按鍵。Mod 接受 Ctrl 或 ⌘（跟原本各處的寫法一樣，macOS 上按 Ctrl 也行）；
 * 其他修飾鍵要完全一樣。`?` 這種要按 Shift 才打得出來的符號不看 Shift。
 */
export function matchKey(e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'>, key: string): boolean {
  const parts = key.split('-')
  const name = parts.pop()!
  const mods = new Set(parts)
  if (mods.has('Mod') !== (e.ctrlKey || e.metaKey)) return false
  if (mods.has('Alt') !== e.altKey) return false
  const symbol = name.length === 1 && !/[a-z0-9]/i.test(name)
  if (!symbol && mods.has('Shift') !== e.shiftKey) return false
  if (name === 'Space') return e.key === ' '
  return e.key.toLowerCase() === name.toLowerCase()
}

export const matchShortcut = (e: KeyboardEvent, id: ShortcutId) => SHORTCUTS[id].keys.some((k) => matchKey(e, k))

/** 焦點在輸入框、編輯器裡（打 `?` 是要打字，不是開快捷鍵總覽）。 */
/** 焦點在編輯器（CodeMirror，唯讀的也算）或其他可以編輯的內容裡：格式快捷鍵歸它們用。 */
export function inEditor(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false
  return target.isContentEditable || target.closest('.cm-editor') !== null
}

export function isTyping(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false
  return target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT'
}
