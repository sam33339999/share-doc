// 指令面板（Ctrl+K）：所有動作都搜得到。
//
// - 元件註冊的指令（commands.ts 的 COMMANDS，現在做得到的才列出來）
// - 編輯器的動作：插入 `/` 選單的所有語法、格式、留言選取的文字（對最後一個有焦點的編輯器做）
// - 打了字但想找頁面：「前往頁面」（快速切換，帶著打的字）和「在全文中搜尋」
import type { EditorView } from '@codemirror/view'
import { clearFormat, FORMAT_KEYS, FORMAT_MARKS, insertSlashCommand, SLASH_COMMANDS, toggleMark, type SlashCommandId } from '@share-doc/editor'
import { useT } from '@share-doc/i18n'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from '@share-doc/ui-kit/components/command'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@share-doc/ui-kit/components/dialog'
import {
  ArrowLeft, ArrowRight, ArrowRightLeft, Bell, BookOpen, Code, Columns2, Copy, Database, Download, Eraser, Eye, FileCode, FilePlus, FileText, FolderPlus, FolderSync, GitBranch, History,
  Keyboard, ListTodo, LogIn, MessageCircleQuestionMark, MessageSquare, MessageSquarePlus, Monitor, Moon, PanelLeft, PanelsLeftRight, PenLine, Pencil, Plus, RefreshCw, Search, Settings, Share2, SquarePlus,
  Sun, TextSearch, Trash2, Type, Upload, type LucideIcon,
  PanelRight, Sparkles, SquarePen, Tags,
  LibraryBig, GraduationCap, FileSearch,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { startCommentFromView } from '../comments'
import { COMMANDS, editorTarget, hasCommand, PALETTE_GROUPS, rankCommands, runCommand, useCommands, type CommandId, type PaletteGroup } from '../commands'
import { formatKey, matchShortcut, SHORTCUTS } from '../shortcuts'
import { useNav } from '../stores'

const ICONS: Record<CommandId, LucideIcon> = {
  back: ArrowLeft,
  forward: ArrowRight,
  switcher: Search,
  search: TextSearch,
  findPage: MessageCircleQuestionMark,
  findInPage: FileSearch,
  toggleSidebar: PanelLeft,
  notifications: Bell,
  myTasks: ListTodo,
  review: GraduationCap,
  books: LibraryBig,
  aiQuick: Sparkles,
  aiPanel: PanelRight,
  aiNew: SquarePen,
  newNote: FilePlus,
  newDatabase: Database,
  newHtml: FileCode,
  newFolder: FolderPlus,
  modeSource: Code,
  modeHybrid: PenLine,
  modeSplit: PanelsLeftRight,
  modePreview: Eye,
  togglePreview: ArrowRightLeft,
  comments: MessageSquare,
  history: History,
  share: Share2,
  renamePage: Pencil,
  copyLink: Copy,
  openInWindow: Columns2,
  trashPage: Trash2,
  settings: Settings,
  aiSettings: Sparkles,
  labelSettings: Tags,
  sync: RefreshCw,
  themeLight: Sun,
  themeDark: Moon,
  themeSystem: Monitor,
  newWorkspace: Plus,
  joinWorkspace: LogIn,
  renameWorkspace: Pencil,
  exportWorkspace: Download,
  importWorkspace: Upload,
  github: GitBranch,
  githubImport: GitBranch,
  mirror: FolderSync,
  shortcuts: Keyboard,
  welcome: BookOpen,
}


const FIND_PAGE = '__find-page__'

/** `/` 選單裡的這幾個跟「格式」重複（格式會包住選取的文字），插入的分組就不列了。 */
const FORMAT_DUPLICATES = new Set<SlashCommandId>(['bold', 'italic', 'strike', 'underline', 'highlight', 'inlineCode'])

interface Item {
  /** cmdk 的 value（不重複）；E2E 用 data-command 找。 */
  key: string
  group: PaletteGroup
  label: string
  keywords: string
  icon: LucideIcon
  /** 右邊顯示：快捷鍵或語法。 */
  hint?: string
  mono?: boolean
  run: () => void
}

/** Ctrl+K 打開、再按一次關掉（全域；編輯器、輸入框裡也可以按）。 */
function usePaletteShortcut() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || !matchShortcut(e, 'palette')) return
      e.preventDefault()
      openPalette(!useCommands.getState().paletteOpen)
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [])
}

/** 打開指令面板（同時關掉快速切換、搜尋、快捷鍵總覽，不會疊好幾層）。 */
export function openPalette(open = true) {
  if (open) {
    useNav.setState({ switcherOpen: false, searchOpen: false })
    useCommands.getState().setShortcutsOpen(false)
  }
  useCommands.getState().setPaletteOpen(open)
}

export function CommandPalette() {
  const t = useT()
  const open = useCommands((s) => s.paletteOpen)
  const handlers = useCommands((s) => s.handlers)
  const [query, setQuery] = useState('')
  /** 選了之後要做的事：等對話框關好、焦點還回去之後才做（才能把焦點交給編輯器、或打開另一個對話框）。 */
  const pending = useRef<(() => void) | null>(null)
  usePaletteShortcut()

  useEffect(() => {
    if (open) setQuery('')
  }, [open])

  // 打開的時候決定對哪個編輯器做（打開後焦點在面板的輸入框，要看打開前的）
  const target = useMemo(() => (open ? editorTarget() : null), [open])

  const items = useMemo(() => {
    if (!open) return []
    const out: Item[] = []
    for (const c of COMMANDS) {
      if (!hasCommand(handlers, c.id)) continue
      const shortcut = 'shortcut' in c ? c.shortcut : undefined
      out.push({
        key: c.id,
        group: c.group,
        label: t(`commands.items.${c.id}`),
        keywords: c.keywords,
        icon: ICONS[c.id],
        hint: shortcut ? formatKey(SHORTCUTS[shortcut].keys[0]!) : undefined,
        run: () => runCommand(c.id),
      })
    }
    if (target) {
      const { view, atEnd } = target
      const onEditor = (action: (v: EditorView) => void) => () => {
        if (atEnd) view.dispatch({ selection: { anchor: view.state.doc.length } })
        view.focus()
        action(view)
      }
      const { from, to } = view.state.selection.main
      if (from !== to) {
        out.push({
          key: 'edit:comment', group: 'edit', label: t('commands.addComment'), keywords: 'comment annotate selection', icon: MessageSquarePlus,
          hint: formatKey(SHORTCUTS.comment.keys[0]!), run: onEditor((v) => startCommentFromView(v, from, to)),
        })
      }
      for (const m of FORMAT_MARKS) {
        out.push({
          key: `format:${m}`, group: 'edit', label: t(`shortcuts.items.${m}`), keywords: `format ${m}`, icon: Type,
          hint: formatKey(FORMAT_KEYS[m]), run: onEditor((v) => toggleMark(v, m)),
        })
      }
      out.push({ key: 'format:clear', group: 'edit', label: t('format.clear'), keywords: 'clear format remove', icon: Eraser, run: onEditor(clearFormat) })
      for (const c of SLASH_COMMANDS) {
        if (FORMAT_DUPLICATES.has(c.id)) continue
        out.push({
          key: `insert:${c.id}`, group: 'insert', label: t('commands.insert', { name: t(`slash.commands.${c.id}`) }), keywords: `insert ${c.keywords} ${c.syntax}`,
          icon: SquarePlus, hint: c.syntax, mono: true, run: onEditor((v) => insertSlashCommand(v, c.id)),
        })
      }
    }
    return out
  }, [open, handlers, target, t])

  const q = query.trim()
  // 沒打字：照分組列出全部。打了字：自己排（cmdk 的模糊比對太寬鬆，分組也不會照分數排），最符合的在最上面、不分組
  const groups = useMemo(
    () =>
      q
        ? [{ g: null, list: rankCommands(items, q) }].filter((x) => x.list.length)
        : PALETTE_GROUPS.map((g) => ({ g, list: items.filter((i) => i.group === g) })).filter((x) => x.list.length),
    [items, q],
  )
  const [selected, setSelected] = useState('')
  useEffect(() => {
    setSelected(groups[0]?.list[0]?.key ?? (q ? FIND_PAGE : ''))
  }, [groups, q])

  const choose = (run: () => void) => {
    pending.current = run
    useCommands.getState().setPaletteOpen(false)
  }

  return (
    <Dialog open={open} onOpenChange={(o) => useCommands.getState().setPaletteOpen(o)}>
      <DialogContent
        className="top-[15%] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-xl"
        showCloseButton={false}
        data-testid="command-palette"
        onCloseAutoFocus={(e) => {
          const run = pending.current
          pending.current = null
          if (!run) return
          e.preventDefault()
          run()
        }}
      >
        <DialogTitle className="sr-only">{t('commands.title')}</DialogTitle>
        <DialogDescription className="sr-only">{t('commands.description')}</DialogDescription>
        {/* vimBindings 關掉：cmdk 預設把 Ctrl+K 當成「上一個」，面板裡再按 Ctrl+K 就關不掉 */}
        <Command shouldFilter={false} vimBindings={false} value={selected} onValueChange={setSelected} loop className="rounded-none!">
          <CommandInput placeholder={t('commands.placeholder')} value={query} onValueChange={setQuery} data-testid="palette-input" />
          <CommandList className="max-h-[60vh]">
            <CommandEmpty>{t('commands.empty')}</CommandEmpty>
            {groups.map(({ g, list }) => (
              <CommandGroup key={g ?? 'results'} heading={g ? t(`commands.groups.${g}`) : undefined}>
                {list.map((it) => (
                  <CommandItem
                    key={it.key}
                    value={it.key}
                    onSelect={() => choose(it.run)}
                    data-testid="palette-item"
                    data-command={it.key}
                  >
                    <it.icon />
                    <span className="truncate">{it.label}</span>
                    {it.hint && <CommandShortcut className={it.mono ? 'font-mono tracking-normal' : undefined}>{it.hint}</CommandShortcut>}
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
            {q && (
              <CommandGroup heading={t('commands.groups.pages')}>
                <CommandItem
                  value={FIND_PAGE}
                  onSelect={() => choose(() => useNav.setState({ switcherOpen: true, switcherSeed: q }))}
                  data-testid="palette-find-page"
                >
                  <FileText />
                  {t('commands.findPage', { query: q })}
                </CommandItem>
                <CommandItem value="__search__" onSelect={() => choose(() => useNav.getState().openSearch(q))} data-testid="palette-search">
                  <TextSearch />
                  {t('commands.searchContent', { query: q })}
                </CommandItem>
              </CommandGroup>
            )}
          </CommandList>
        </Command>
        <div className="flex items-center gap-3 border-t px-3 py-1.5 text-xs text-muted-foreground">
          <span>{t('commands.footer')}</span>
          <div className="flex-1" />
          <button className="hover:text-foreground" onClick={() => choose(() => useCommands.getState().setShortcutsOpen(true))} data-testid="palette-shortcuts">
            {t('commands.items.shortcuts')} <kbd className="font-mono">?</kbd>
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
