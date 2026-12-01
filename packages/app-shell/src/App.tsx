import { validateSyncConfig, type Host, type WorkspaceInfo } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { Toaster } from '@share-doc/ui-kit/components/sonner'
import { TooltipProvider } from '@share-doc/ui-kit/components/tooltip'
import { lazy, Suspense, useCallback, useEffect, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { NotePage } from './components/NotePage'
import { QuickSwitcher } from './components/QuickSwitcher'
import { SearchDialog } from './components/SearchDialog'
import { Sidebar } from './components/Sidebar'
import { ReadOnlyBanner } from './components/SyncPanel'
import { WorkspaceSwitcher } from './components/WorkspaceSwitcher'
import { HostProvider, useHost } from './host-context'
import { pushRecent } from './recent'
import { useNav } from './stores'
import { LinkMaintenance } from './link-maintenance'
import { usePresenceUserSync } from './presence'
import { useTheme } from './theme'
import { useWorkspace, WorkspaceProvider } from './workspace-context'

// Database（TanStack Table、dnd-kit…）只有打開資料庫時才載入，不放進主 bundle。
const DatabasePage = lazy(() => import('./components/DatabasePage').then((m) => ({ default: m.DatabasePage })))

const LAST_WS_KEY = 'sd:last-workspace'
const lastDocKey = (ws: string) => `sd:last-doc:${ws}`

/** 各種頁面的擴充點（Database、GIF 等之後的里程碑會用到）。 */
export interface AppExtensions {
  renderDatabase?: (nodeId: string) => ReactNode
  sidebarFooter?: ReactNode
}

function Loading() {
  const t = useT()
  return <div className="p-8 text-muted-foreground">{t('app.loading')}</div>
}

function MainPane({ ext }: { ext: AppExtensions }) {
  const t = useT()
  const { tree, info } = useWorkspace()
  const { current, open } = useNav()

  // 記住每個 workspace 最後開啟的文件
  useEffect(() => {
    if (current === null) {
      const last = localStorage.getItem(lastDocKey(info.id))
      if (last && tree.has(last)) open(last)
    } else {
      localStorage.setItem(lastDocKey(info.id), current)
      pushRecent(info.id, current)
    }
  }, [current, info.id, tree, open])

  const node = current ? tree.get(current) : undefined
  if (!node || node.kind === 'folder') {
    return <div className="flex h-full items-center justify-center text-sm text-muted-foreground">{t('note.nothingOpen')}</div>
  }
  if (node.kind === 'database') {
    if (ext.renderDatabase) return <>{ext.renderDatabase(node.id)}</>
    return (
      <Suspense fallback={<div className="p-6 text-sm text-muted-foreground">{t('app.loading')}</div>}>
        <DatabasePage key={node.id} node={node} />
      </Suspense>
    )
  }
  return <NotePage key={node.id} node={node} />
}

function Shell({ ext }: { ext: AppExtensions }) {
  const { host, registry, presence } = useHost()
  const t = useT()
  usePresenceUserSync()
  const [list, setList] = useState<WorkspaceInfo[]>([])
  const [ws, setWs] = useState<WorkspaceInfo | null>(null)
  const [error, setError] = useState<string | null>(null)

  const openWs = useCallback(
    async (w: WorkspaceInfo) => {
      presence.clear()
      registry.clear()
      useNav.setState({ current: null, renaming: null, expanded: new Set(), pendingRow: null })
      await host.openWorkspace(w.id)
      localStorage.setItem(LAST_WS_KEY, w.id)
      setWs(w)
    },
    [host, registry, presence],
  )

  useEffect(() => {
    void (async () => {
      try {
        let all = await host.listWorkspaces()
        if (all.length === 0) all = [await host.createWorkspace(t('workspace.default'))]
        setList(all)
        const last = localStorage.getItem(LAST_WS_KEY)
        await openWs(all.find((w) => w.id === last) ?? all[0]!)
      } catch (e) {
        setError(String(e))
      }
    })()
  }, [host, t, openWs])

  // 關掉分頁或視窗：告訴別人我離開了（不然要等 30 秒逾時，別人那邊的游標才會消失）
  useEffect(() => {
    const leave = () => presence.clear()
    addEventListener('pagehide', leave)
    return () => removeEventListener('pagehide', leave)
  }, [presence])

  if (error) return <div role="alert" className="p-8 text-destructive">{t('error.generic', { message: error })}</div>
  if (!ws) return <Loading />

  const header = (
    <WorkspaceSwitcher
      current={ws}
      list={list}
      onSwitch={(id) => {
        const w = list.find((x) => x.id === id)
        if (w && w.id !== ws.id) void openWs(w)
      }}
      onCreate={async (name) => {
        const w = await host.createWorkspace(name)
        setList(await host.listWorkspaces())
        await openWs(w)
      }}
      onExport={async () => {
        try {
          const r = await host.exportWorkspace()
          if (r) toast.success(t('transfer.exported', r))
        } catch (e) {
          toast.error(t('transfer.failed', { message: String(e) }))
        }
      }}
      onImport={async () => {
        try {
          const r = await host.importWorkspace()
          if (!r) return
          setList(await host.listWorkspaces())
          await openWs(r.workspace)
          toast.success(t('transfer.imported', { ...r.report }))
          if (r.report.warnings.length) {
            console.warn('[share-doc] 匯入警告', r.report.warnings)
            toast.warning(t('transfer.warnings', { count: r.report.warnings.length }))
          }
        } catch (e) {
          toast.error(t('transfer.failed', { message: String(e) }))
        }
      }}
      onJoin={async (name, config) => {
        const c = validateSyncConfig(config) // 先檢查，避免留下用不到的空工作區
        const w = await host.createWorkspace(name)
        await openWs(w)
        await host.setSyncConfig(c)
        setList(await host.listWorkspaces())
      }}
      onToggleMirror={
        host.platform === 'desktop'
          ? async () => {
              try {
                const dir = await host.setMirror(!ws.mirror)
                const all = await host.listWorkspaces()
                setList(all)
                setWs(all.find((w) => w.id === ws.id) ?? ws)
                if (dir) toast.success(t('mirror.started', { dir }))
                else if (ws.mirror) toast.success(t('mirror.stopped'))
              } catch (e) {
                toast.error(t('mirror.failed', { message: e instanceof Error ? e.message : String(e) }))
              }
            }
          : undefined
      }
      onGitHubImport={async (input) => {
        const r = await host.importFromGitHub(input)
        setList(await host.listWorkspaces())
        await openWs(r.workspace)
        toast.success(t('transfer.imported', { ...r.report }))
      }}
      onLeave={async (deleteLocal) => {
        const synced = !!(await host.getSyncConfig())
        if (synced) {
          const r = await host.leaveWorkspace()
          if (!r.ok) return r.code === 'last-owner' ? t('workspace.lastOwner') : r.message
        }
        if (deleteLocal) {
          // 先切到別的工作區（目前打開的刪不掉），沒有別的就建一個
          const others = (await host.listWorkspaces()).filter((w) => w.id !== ws.id)
          const next = others[0] ?? (await host.createWorkspace(t('workspace.default')))
          await openWs(next)
          await host.deleteWorkspace(ws.id)
          setList(await host.listWorkspaces())
          toast.success(synced ? t('workspace.leftDeleted', { name: ws.name }) : t('workspace.deleted', { name: ws.name }))
        } else {
          const all = await host.listWorkspaces()
          setList(all)
          setWs(all.find((w) => w.id === ws.id) ?? ws)
          toast.success(t('workspace.left', { name: ws.name }))
        }
        return null
      }}
      onRename={async (name) => {
        await host.renameWorkspace(ws.id, name)
        const all = await host.listWorkspaces()
        setList(all)
        setWs(all.find((w) => w.id === ws.id) ?? ws)
      }}
    />
  )

  return (
    <WorkspaceProvider key={ws.id} info={ws} fallback={<Loading />}>
      <LinkMaintenance>
        <div className="flex h-screen overflow-hidden" data-region="app">
          <Sidebar header={header} footer={ext.sidebarFooter} />
          <main className="flex min-w-0 flex-1 flex-col" data-region="main">
            <ReadOnlyBanner />
            <div className="min-h-0 flex-1">
              <MainPane ext={ext} />
            </div>
          </main>
        </div>
        <QuickSwitcher />
        <SearchDialog />
      </LinkMaintenance>
    </WorkspaceProvider>
  )
}

export function App({ host, extensions = {} }: { host: Host; extensions?: AppExtensions }) {
  const mode = useTheme((s) => s.mode)
  return (
    <HostProvider host={host}>
      <TooltipProvider delayDuration={400}>
        <Shell ext={extensions} />
      </TooltipProvider>
      <Toaster theme={mode} position="bottom-right" />
    </HostProvider>
  )
}
