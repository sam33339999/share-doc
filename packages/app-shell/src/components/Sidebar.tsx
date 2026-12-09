import { useT } from '@share-doc/i18n'
import { Button } from '@share-doc/ui-kit/components/button'
import { ScrollArea } from '@share-doc/ui-kit/components/scroll-area'
import { Tooltip, TooltipContent, TooltipTrigger } from '@share-doc/ui-kit/components/tooltip'
import { ArrowLeft, ArrowRight, Command, Database, FileCode, FilePlus, FolderPlus, GraduationCap, Keyboard, LibraryBig, ListTodo, MessageCircleQuestionMark, PanelLeftClose, PanelLeftOpen, Search, TextSearch } from 'lucide-react'
import { useEffect, useRef, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { useCommand } from '../commands'
import { canGoBack, canGoForward, goBack, goForward, useNavHistory } from '../nav-history'
import { inEditor, isMac, isTyping, shortcutText, matchShortcut } from '../shortcuts'
import { SIDEBAR_DEFAULT_WIDTH, useSidebar } from '../sidebar'
import { useNav } from '../stores'
import { openFind } from '../find'
import { TASKS_PAGE } from '../tasks'
import { BOOKS_PAGE } from '../books'
import { REVIEW_PAGE } from '../review'
import { useHost } from '../host-context'
import { useWorkspace } from '../workspace-context'
import { openPalette } from './CommandPalette'
import { LabelFilterBar, LabelNotes, useActiveLabel } from './LabelFilter'
import { NotificationsButton } from './Notifications'
import { openShortcuts } from './ShortcutsDialog'
import { SettingsButton } from './SettingsDialog'
import { SyncIndicator, useReadOnly } from './SyncPanel'
import { TrashSection } from './TrashSection'
import { TreeView, useCreateNode } from './TreeView'

function IconButton({ label, onClick, children, testId, side, disabled }: { label: string; onClick: () => void; children: ReactNode; testId?: string; side?: 'right'; disabled?: boolean }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label={label} onClick={onClick} data-testid={testId} disabled={disabled}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side={side}>{label}</TooltipContent>
    </Tooltip>
  )
}

/** Ctrl+\ (macOS 是 ⌘+\)：收起／展開側欄。不在編輯器裡時 Ctrl+B 也可以（編輯器裡是粗體）。 */
function useToggleShortcut() {
  const toggle = useSidebar((s) => s.toggle)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return
      if (matchShortcut(e, 'toggleSidebar') || (matchShortcut(e, 'toggleSidebarOutside') && !e.defaultPrevented && !inEditor(e.target))) {
        e.preventDefault()
        toggle()
      }
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [toggle])
}

/** Alt+←／→：上一頁、下一頁。先攔下來，不然瀏覽器、編輯器各自也會處理。 */
function useHistoryShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return
      const back = matchShortcut(e, 'back')
      if (!back && !matchShortcut(e, 'forward')) return
      // macOS 的編輯器、輸入框裡 ⌥←／⌥→ 是一次移動一個字
      if (isMac() && (inEditor(e.target) || isTyping(e.target))) return
      e.preventDefault()
      e.stopPropagation()
      if (back) goBack()
      else goForward()
    }
    addEventListener('keydown', onKey, true)
    return () => removeEventListener('keydown', onKey, true)
  }, [])
}

/** 上一頁、下一頁：點連結（雙向連結、反向連結、搜尋…）過去之後回到剛才那頁。 */
function HistoryButtons({ side }: { side?: 'right' }) {
  const t = useT()
  const back = useNavHistory(canGoBack)
  const forward = useNavHistory(canGoForward)
  return (
    <>
      <IconButton label={`${t('sidebar.back')} (${shortcutText('back')})`} onClick={() => goBack()} disabled={!back} testId="nav-back" side={side}>
        <ArrowLeft />
      </IconButton>
      <IconButton label={`${t('sidebar.forward')} (${shortcutText('forward')})`} onClick={() => goForward()} disabled={!forward} testId="nav-forward" side={side}>
        <ArrowRight />
      </IconButton>
    </>
  )
}

/** 側欄右邊的拖曳把手：拖曳改寬度，按兩下恢復預設。 */
function ResizeHandle() {
  const t = useT()
  const setWidth = useSidebar((s) => s.setWidth)
  const save = useSidebar((s) => s.save)
  const drag = useRef<{ x: number; width: number } | null>(null)
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { x: e.clientX, width: useSidebar.getState().width }
  }
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current) setWidth(drag.current.width + e.clientX - drag.current.x)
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
      aria-label={t('sidebar.resize')}
      title={t('sidebar.resize')}
      className="absolute inset-y-0 -right-1 z-10 w-2 cursor-col-resize touch-none after:absolute after:inset-y-0 after:left-1/2 after:w-px after:-translate-x-1/2 after:bg-transparent after:transition-colors hover:after:bg-ring active:after:bg-ring"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={() => {
        setWidth(SIDEBAR_DEFAULT_WIDTH)
        save()
      }}
      data-testid="sidebar-resize"
    />
  )
}

export function Sidebar({ header, footer }: { header: ReactNode; footer?: ReactNode }) {
  const t = useT()
  const { host } = useHost()
  const create = useCreateNode()
  const setSwitcherOpen = useNav((s) => s.setSwitcherOpen)
  const setSearchOpen = useNav((s) => s.setSearchOpen)
  const openPage = useNav((s) => s.open)
  const { info } = useWorkspace()
  const readOnly = useReadOnly()
  const { collapsed, width, toggle } = useSidebar()
  const activeLabel = useActiveLabel()
  useToggleShortcut()
  useHistoryShortcuts()
  const hist = useNavHistory()
  useCommand('switcher', () => setSwitcherOpen(true))
  useCommand('search', () => setSearchOpen(true))
  useCommand('toggleSidebar', toggle)
  useCommand('back', canGoBack(hist) && (() => goBack()))
  useCommand('forward', canGoForward(hist) && (() => goForward()))
  useCommand('myTasks', () => openPage(TASKS_PAGE))
  useCommand('review', () => openPage(REVIEW_PAGE))
  // 書架只有桌面版有（書存在這台電腦）
  const hasBooks = host.platform === 'desktop'
  useCommand('books', hasBooks && (() => openPage(BOOKS_PAGE)))
  useCommand('findPage', () => openFind())
  useCommand('newNote', !readOnly && (() => create('note')))
  useCommand('newDatabase', !readOnly && (() => create('database')))
  useCommand('newHtml', !readOnly && (() => create('html')))
  useCommand('newFolder', !readOnly && (() => create('folder')))
  const toggleHint = shortcutText('toggleSidebar')
  const findLabel = `${t('find.title')} (${shortcutText('findPage')} ×2)`
  const searchLabel = `${t('search.title')} (${shortcutText('search')})`
  const switcherLabel = `${t('switcher.title')} (${shortcutText('switcher')})`
  const paletteLabel = `${t('commands.title')} (${shortcutText('palette')})`
  const shortcutsLabel = `${t('shortcuts.title')} (${shortcutText('shortcuts')})`

  // 收起來：只留一排圖示。上面是展開、新增、搜尋、我的任務；下面和展開時的底部一樣（指令面板、快捷鍵、通知、設定、同步狀態）
  if (collapsed) {
    return (
      <aside className="flex h-full w-11 shrink-0 flex-col items-center gap-0.5 border-r bg-sidebar py-2 text-sidebar-foreground" data-region="sidebar" data-collapsed="true">
        <IconButton label={`${t('sidebar.expand')} (${toggleHint})`} onClick={toggle} testId="sidebar-toggle" side="right">
          <PanelLeftOpen />
        </IconButton>
        <HistoryButtons side="right" />
        {!readOnly && (
          <IconButton label={t('tree.newNote')} onClick={() => create('note')} testId="new-note" side="right">
            <FilePlus />
          </IconButton>
        )}
        <IconButton label={searchLabel} onClick={() => setSearchOpen(true)} testId="open-search" side="right">
          <TextSearch />
        </IconButton>
        <IconButton label={switcherLabel} onClick={() => setSwitcherOpen(true)} testId="open-switcher" side="right">
          <Search />
        </IconButton>
        <IconButton label={findLabel} onClick={() => openFind()} testId="open-find" side="right">
          <MessageCircleQuestionMark />
        </IconButton>
        <IconButton label={t('tasks.title')} onClick={() => openPage(TASKS_PAGE)} testId="open-my-tasks" side="right">
          <ListTodo />
        </IconButton>
        <IconButton label={t('review.title')} onClick={() => openPage(REVIEW_PAGE)} testId="open-review" side="right">
          <GraduationCap />
        </IconButton>
        {hasBooks && (
          <IconButton label={t('books.title')} onClick={() => openPage(BOOKS_PAGE)} testId="open-books" side="right">
            <LibraryBig />
          </IconButton>
        )}
        <div className="flex-1" />
        <IconButton label={paletteLabel} onClick={() => openPalette()} testId="open-palette" side="right">
          <Command />
        </IconButton>
        <IconButton label={shortcutsLabel} onClick={() => openShortcuts()} testId="open-shortcuts" side="right">
          <Keyboard />
        </IconButton>
        <NotificationsButton compact />
        <SettingsButton />
        <SyncIndicator workspaceId={info.id} workspaceName={info.name} compact />
      </aside>
    )
  }

  return (
    <aside className="relative flex h-full shrink-0 flex-col border-r bg-sidebar text-sidebar-foreground" style={{ width }} data-region="sidebar" data-collapsed="false">
      <div className="flex items-center gap-1 p-2">
        <div className="min-w-0 flex-1">{header}</div>
        <HistoryButtons />
        <IconButton label={`${t('sidebar.collapse')} (${toggleHint})`} onClick={toggle} testId="sidebar-toggle">
          <PanelLeftClose />
        </IconButton>
      </div>
      {/* 新增 + 找頁面。其他（通知、指令面板、快捷鍵、設定）在底部；這排的寬度決定了 SIDEBAR_MIN_WIDTH，再加按鈕要一起改。真的放不下時換行，不會擠出側欄 */}
      <div className="flex flex-wrap items-center gap-0.5 px-2 pb-2">
        {!readOnly && (
          <>
            <IconButton label={t('tree.newNote')} onClick={() => create('note')} testId="new-note">
              <FilePlus />
            </IconButton>
            <IconButton label={t('tree.newFolder')} onClick={() => create('folder')} testId="new-folder">
              <FolderPlus />
            </IconButton>
            <IconButton label={t('tree.newDatabase')} onClick={() => create('database')} testId="new-database">
              <Database />
            </IconButton>
            <IconButton label={t('tree.newHtml')} onClick={() => create('html')} testId="new-html">
              <FileCode />
            </IconButton>
          </>
        )}
        {/* -ml-0.5：這個空白前後各有一個間距，抵掉一個，不然預設寬度下 8 個按鈕差 1px 放不下、最後一個會掉到下一行 */}
        <div className="-ml-0.5 flex-1" />
        <IconButton label={searchLabel} onClick={() => setSearchOpen(true)} testId="open-search">
          <TextSearch />
        </IconButton>
        <IconButton label={switcherLabel} onClick={() => setSwitcherOpen(true)} testId="open-switcher">
          <Search />
        </IconButton>
        <IconButton label={findLabel} onClick={() => openFind()} testId="open-find">
          <MessageCircleQuestionMark />
        </IconButton>
        <IconButton label={t('tasks.title')} onClick={() => openPage(TASKS_PAGE)} testId="open-my-tasks">
          <ListTodo />
        </IconButton>
      </div>
      <LabelFilterBar />
      {/* 依標籤篩選時，檔案樹換成貼著那個標籤的筆記清單 */}
      <ScrollArea className="min-h-0 flex-1">{activeLabel ? <LabelNotes labelId={activeLabel.id} name={activeLabel.name} /> : <TreeView />}</ScrollArea>
      <TrashSection />
      <div className="flex flex-wrap items-center gap-1 border-t p-2">
        <SettingsButton />
        <NotificationsButton />
        {/* 複習、書架放在底部：頂端那排在預設寬度已經排滿了 */}
        <IconButton label={t('review.title')} onClick={() => openPage(REVIEW_PAGE)} testId="open-review">
          <GraduationCap />
        </IconButton>
        {hasBooks && (
          <IconButton label={t('books.title')} onClick={() => openPage(BOOKS_PAGE)} testId="open-books">
            <LibraryBig />
          </IconButton>
        )}
        <IconButton label={paletteLabel} onClick={() => openPalette()} testId="open-palette">
          <Command />
        </IconButton>
        <IconButton label={shortcutsLabel} onClick={() => openShortcuts()} testId="open-shortcuts">
          <Keyboard />
        </IconButton>
        {footer}
        <div className="flex-1" />
        <SyncIndicator workspaceId={info.id} workspaceName={info.name} />
      </div>
      <ResizeHandle />
    </aside>
  )
}
