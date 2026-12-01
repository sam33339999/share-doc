import { useT } from '@share-doc/i18n'
import { Button } from '@share-doc/ui-kit/components/button'
import { ScrollArea } from '@share-doc/ui-kit/components/scroll-area'
import { Tooltip, TooltipContent, TooltipTrigger } from '@share-doc/ui-kit/components/tooltip'
import { Database, FilePlus, FolderPlus, Search, TextSearch } from 'lucide-react'
import type { ReactNode } from 'react'
import { useNav } from '../stores'
import { useWorkspace } from '../workspace-context'
import { SettingsButton } from './SettingsDialog'
import { SyncIndicator, useReadOnly } from './SyncPanel'
import { TrashSection } from './TrashSection'
import { TreeView, useCreateNode } from './TreeView'

function IconButton({ label, onClick, children, testId }: { label: string; onClick: () => void; children: ReactNode; testId?: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label={label} onClick={onClick} data-testid={testId}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

export function Sidebar({ header, footer }: { header: ReactNode; footer?: ReactNode }) {
  const t = useT()
  const create = useCreateNode()
  const setSwitcherOpen = useNav((s) => s.setSwitcherOpen)
  const setSearchOpen = useNav((s) => s.setSearchOpen)
  const { info } = useWorkspace()
  const readOnly = useReadOnly()
  return (
    <aside className="flex h-full w-64 shrink-0 flex-col border-r bg-sidebar text-sidebar-foreground" data-region="sidebar">
      <div className="p-2">{header}</div>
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
          </>
        )}
        <div className="flex-1" />
        <IconButton label={`${t('search.title')} (Ctrl+Shift+F)`} onClick={() => setSearchOpen(true)} testId="open-search">
          <TextSearch />
        </IconButton>
        <IconButton label={`${t('switcher.title')} (Ctrl+P)`} onClick={() => setSwitcherOpen(true)} testId="open-switcher">
          <Search />
        </IconButton>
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
    </aside>
  )
}
