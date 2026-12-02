import { useT } from '@share-doc/i18n'
import { Button } from '@share-doc/ui-kit/components/button'
import { ScrollArea } from '@share-doc/ui-kit/components/scroll-area'
import { Tooltip, TooltipContent, TooltipTrigger } from '@share-doc/ui-kit/components/tooltip'
import { Database, FileCode, FilePlus, FolderPlus, ListTodo, PanelLeftClose, PanelLeftOpen, Search, TextSearch } from 'lucide-react'
import { useEffect, useRef, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { SIDEBAR_DEFAULT_WIDTH, useSidebar } from '../sidebar'
import { useNav } from '../stores'
import { TASKS_PAGE } from '../tasks'
import { useWorkspace } from '../workspace-context'
import { NotificationsButton } from './Notifications'
import { SettingsButton } from './SettingsDialog'
import { SyncIndicator, useReadOnly } from './SyncPanel'
import { TrashSection } from './TrashSection'
import { TreeView, useCreateNode } from './TreeView'

const TOGGLE_HINT = 'Ctrl+\\'

function IconButton({ label, onClick, children, testId, side }: { label: string; onClick: () => void; children: ReactNode; testId?: string; side?: 'right' }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label={label} onClick={onClick} data-testid={testId}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side={side}>{label}</TooltipContent>
    </Tooltip>
  )
}

/** Ctrl+\ (macOS 是 ⌘+\)：收起／展開側欄。 */
function useToggleShortcut() {
  const toggle = useSidebar((s) => s.toggle)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key === '\\') {
        e.preventDefault()
        toggle()
      }
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [toggle])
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
  const create = useCreateNode()
  const setSwitcherOpen = useNav((s) => s.setSwitcherOpen)
  const setSearchOpen = useNav((s) => s.setSearchOpen)
  const openPage = useNav((s) => s.open)
  const { info } = useWorkspace()
  const readOnly = useReadOnly()
  const { collapsed, width, toggle } = useSidebar()
  useToggleShortcut()

  // 收起來：只留一排圖示（展開、新增、搜尋、設定、同步狀態）
  if (collapsed) {
    return (
      <aside className="flex h-full w-11 shrink-0 flex-col items-center gap-0.5 border-r bg-sidebar py-2 text-sidebar-foreground" data-region="sidebar" data-collapsed="true">
        <IconButton label={`${t('sidebar.expand')} (${TOGGLE_HINT})`} onClick={toggle} testId="sidebar-toggle" side="right">
          <PanelLeftOpen />
        </IconButton>
        {!readOnly && (
          <IconButton label={t('tree.newNote')} onClick={() => create('note')} testId="new-note" side="right">
            <FilePlus />
          </IconButton>
        )}
        <IconButton label={`${t('search.title')} (Ctrl+Shift+F)`} onClick={() => setSearchOpen(true)} testId="open-search" side="right">
          <TextSearch />
        </IconButton>
        <IconButton label={`${t('switcher.title')} (Ctrl+P)`} onClick={() => setSwitcherOpen(true)} testId="open-switcher" side="right">
          <Search />
        </IconButton>
        <IconButton label={t('tasks.title')} onClick={() => openPage(TASKS_PAGE)} testId="open-my-tasks" side="right">
          <ListTodo />
        </IconButton>
        <NotificationsButton compact />
        <div className="flex-1" />
        <SettingsButton />
        <SyncIndicator workspaceId={info.id} workspaceName={info.name} compact />
      </aside>
    )
  }

  return (
    <aside className="relative flex h-full shrink-0 flex-col border-r bg-sidebar text-sidebar-foreground" style={{ width }} data-region="sidebar" data-collapsed="false">
      <div className="flex items-center gap-1 p-2">
        <div className="min-w-0 flex-1">{header}</div>
        <IconButton label={`${t('sidebar.collapse')} (${TOGGLE_HINT})`} onClick={toggle} testId="sidebar-toggle">
          <PanelLeftClose />
        </IconButton>
      </div>
      <div className="flex items-center gap-0.5 px-2 pb-2">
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
        <div className="flex-1" />
        <IconButton label={`${t('search.title')} (Ctrl+Shift+F)`} onClick={() => setSearchOpen(true)} testId="open-search">
          <TextSearch />
        </IconButton>
        <IconButton label={`${t('switcher.title')} (Ctrl+P)`} onClick={() => setSwitcherOpen(true)} testId="open-switcher">
          <Search />
        </IconButton>
        <IconButton label={t('tasks.title')} onClick={() => openPage(TASKS_PAGE)} testId="open-my-tasks">
          <ListTodo />
        </IconButton>
        <NotificationsButton />
      </div>
      <ScrollArea className="min-h-0 flex-1">
        <TreeView />
      </ScrollArea>
      <TrashSection />
      <div className="flex items-center gap-1 border-t p-2">
        <SettingsButton />
        {footer}
        <div className="flex-1" />
        <SyncIndicator workspaceId={info.id} workspaceName={info.name} />
      </div>
      <ResizeHandle />
    </aside>
  )
}
