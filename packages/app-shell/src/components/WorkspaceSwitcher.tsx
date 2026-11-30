import type { SyncConfig, WorkspaceInfo } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@share-doc/ui-kit/components/dropdown-menu'
import { ChevronsUpDown } from 'lucide-react'
import { useState } from 'react'
import { APP_VERSION } from '../version'
import { PromptDialog } from './PromptDialog'
import { GitHubDialog, GitHubImportDialog } from './GitHubPanel'
import { JoinDialog } from './SyncPanel'

export function WorkspaceSwitcher(props: {
  current: WorkspaceInfo
  list: WorkspaceInfo[]
  onSwitch: (id: string) => void
  onCreate: (name: string) => void
  onRename: (name: string) => void
  onExport: () => void
  onImport: () => void
  onJoin: (name: string, config: SyncConfig) => Promise<void>
  /** 只有桌面版有：開啟或關閉鏡像資料夾。 */
  onToggleMirror?: () => void
  onGitHubImport: (input: { repo: string; branch?: string; token?: string }) => Promise<void>
}) {
  const t = useT()
  const [dialog, setDialog] = useState<'create' | 'rename' | 'join' | 'github' | 'github-import' | null>(null)
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm font-medium hover:bg-sidebar-accent"
          data-testid="workspace-switcher"
        >
          <span className="flex size-6 items-center justify-center rounded bg-primary text-xs text-primary-foreground">
            {props.current.name.slice(0, 1)}
          </span>
          <span className="flex-1 truncate" data-testid="workspace-name">
            {props.current.name}
          </span>
          <ChevronsUpDown className="size-4 text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-60">
          <DropdownMenuLabel>{t('workspace.switch')}</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={props.current.id} onValueChange={props.onSwitch}>
            {props.list.map((w) => (
              <DropdownMenuRadioItem key={w.id} value={w.id}>
                {w.name}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setDialog('create')}>{t('workspace.create')}…</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setDialog('join')} data-testid="join-workspace">
            {t('sync.joinTitle')}…
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setDialog('rename')}>{t('workspace.rename')}…</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={props.onExport} data-testid="export-workspace">
            {t('transfer.export')}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={props.onImport} data-testid="import-workspace">
            {t('transfer.import')}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setDialog('github')} data-testid="github-settings">
            {t('github.menu')}…
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setDialog('github-import')} data-testid="github-import">
            {t('github.importTitle')}…
          </DropdownMenuItem>
          {props.onToggleMirror && (
            <DropdownMenuItem onSelect={props.onToggleMirror} data-testid="toggle-mirror" title={props.current.mirror}>
              {props.current.mirror ? t('mirror.stop') : `${t('mirror.start')}…`}
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuLabel className="text-xs font-normal text-muted-foreground" data-testid="app-version">
            share-doc v{APP_VERSION}
          </DropdownMenuLabel>
        </DropdownMenuContent>
      </DropdownMenu>
      <PromptDialog
        open={dialog === 'create'}
        title={t('workspace.createTitle')}
        placeholder={t('workspace.namePlaceholder')}
        confirmLabel={t('common.create')}
        onClose={() => setDialog(null)}
        onSubmit={props.onCreate}
      />
      <JoinDialog open={dialog === 'join'} onClose={() => setDialog(null)} onJoin={props.onJoin} />
      <GitHubDialog open={dialog === 'github'} onClose={() => setDialog(null)} />
      <GitHubImportDialog open={dialog === 'github-import'} onClose={() => setDialog(null)} onImport={props.onGitHubImport} />
      <PromptDialog
        open={dialog === 'rename'}
        title={t('workspace.renameTitle')}
        initial={props.current.name}
        placeholder={t('workspace.namePlaceholder')}
        onClose={() => setDialog(null)}
        onSubmit={props.onRename}
      />
    </>
  )
}
