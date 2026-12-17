import { externalLink, formatRoute, parseRoute, validateSyncConfig, type Host, type Route, type WorkspaceInfo } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { trashNode } from '@share-doc/model'
import { Toaster } from '@share-doc/ui-kit/components/sonner'
import { TooltipProvider } from '@share-doc/ui-kit/components/tooltip'
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { deleteWorkspaceChats } from './ai/chat'
import { AiCommands, AiPanel, AiQuick } from './components/AiChat'
import { CommandPalette } from './components/CommandPalette'
import { MobileBar } from './components/MobileBar'
import { MobileEditBar } from './components/MobileEditBar'
import { NotePage } from './components/NotePage'
import { FIND_SCOPE, PageFindBar } from './components/PageFindBar'
import { FindPage } from './components/FindPage'
import { MyTasksPage } from './components/MyTasksPage'
import { HtmlPage } from './components/HtmlPage'
import { QuickSwitcher } from './components/QuickSwitcher'
import { SearchDialog } from './components/SearchDialog'
import { ShortcutsDialog } from './components/ShortcutsDialog'
import { Sidebar } from './components/Sidebar'
import { ReadOnlyBanner, useReadOnly } from './components/SyncPanel'
import { useCommand } from './commands'
import { WorkspaceSwitcher } from './components/WorkspaceSwitcher'
import { HostProvider, useHost } from './host-context'
import { useIsMobile, useVisualViewport } from './mobile'
import { pushRecent } from './recent'
import { initNavHistory, syncNavHistory, writeHistory, type HistoryEntry } from './nav-history'
import { useNav } from './stores'
import { FIND_PAGE } from './find'
import { TASKS_PAGE } from './tasks'
import { REVIEW_PAGE } from './review'
import { ReviewPage } from './components/ReviewPage'
import { CardsDialog } from './components/CardsDialog'
import { bookIdOf, BOOKS_PAGE, bookTitle, isSpecialPage, useBooks } from './books'
import { LinkMaintenance } from './link-maintenance'
import { usePresenceUserSync } from './presence'
import { useTheme } from './theme'
import { addWelcomePage, findWelcomePage, needsWelcome } from './welcome'
import { useWorkspace, WorkspaceProvider } from './workspace-context'

// Database（TanStack Table、dnd-kit…）只有打開資料庫時才載入，不放進主 bundle。
const DatabasePage = lazy(() => import('./components/DatabasePage').then((m) => ({ default: m.DatabasePage })))
// 書架和閱讀器（EPUB 的解析）只有打開時才載入。
const BooksPage = lazy(() => import('./components/Books').then((m) => ({ default: m.BooksPage })))
const BookReader = lazy(() => import('./components/Books').then((m) => ({ default: m.BookReader })))

const LAST_WS_KEY = 'sd:last-workspace'
const lastDocKey = (ws: string) => `sd:last-doc:${ws}`
/** 這筆瀏覽紀錄的資料列是不是彈窗（在資料庫裡點開的）；沒記的（連結、手動改網址）是整頁。 */
const historyPeek = () => !!(history.state as HistoryEntry | null)?.peek
const hasHistoryIndex = () => typeof (history.state as HistoryEntry | null)?.i === 'number'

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
  const { host } = useHost()
  const { tree, info } = useWorkspace()
  const { current, open } = useNav()
  // 書架、書：只有桌面版有（書存在這台電腦，見 books.ts）
  const desktop = host.platform === 'desktop'
  const bookId = desktop ? bookIdOf(current) : null
  const book = useBooks((s) => (bookId ? s.books?.find((b) => b.id === bookId) : undefined))

  // 記住每個 workspace 最後開啟的文件
  useEffect(() => {
    if (current === null) {
      const last = localStorage.getItem(lastDocKey(info.id))
      if (last && tree.has(last)) open(last)
    } else if (!isSpecialPage(current)) {
      localStorage.setItem(lastDocKey(info.id), current)
      pushRecent(info.id, current)
    }
  }, [current, info.id, tree, open])

  const node = current ? tree.get(current) : undefined
  // 視窗標題（桌面版開好幾個視窗時分得出來）
  const title =
    current === TASKS_PAGE ? t('tasks.title')
    : current === REVIEW_PAGE ? t('review.title')
    : current === FIND_PAGE ? t('find.title')
    : bookId ? (book ? bookTitle(book) : t('books.title'))
    : desktop && current === BOOKS_PAGE ? t('books.title')
    : node && node.kind !== 'folder' ? node.title || t('note.titlePlaceholder')
    : null
  useEffect(() => {
    document.title = title ? `${title} - share-doc` : 'share-doc'
  }, [title])
  if (current === TASKS_PAGE) return <MyTasksPage />
  if (current === REVIEW_PAGE) return <ReviewPage />
  if (current === FIND_PAGE) return <FindPage />
  if (bookId || (desktop && current === BOOKS_PAGE)) {
    return <Suspense fallback={<div className="p-6 text-sm text-muted-foreground">{t('app.loading')}</div>}>{bookId ? <BookReader key={bookId} id={bookId} /> : <BooksPage />}</Suspense>
  }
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
  if (node.kind === 'html') return <HtmlPage key={node.id} node={node} />
  return <NotePage key={node.id} node={node} />
}

/** 打開的頁面能做的事（指令面板）：重新命名、複製連結、在新視窗開、移到垃圾桶。跟檔案樹的右鍵選單一樣。 */
function PageCommands() {
  const t = useT()
  const { host } = useHost()
  const { doc, tree, info } = useWorkspace()
  const { current, open, row } = useNav()
  const readOnly = useReadOnly()
  const node = current ? tree.get(current) : undefined
  const page = node && node.kind !== 'folder' ? node : null
  // 點開了資料列：連結、新視窗指到這一列
  const route = page ? { workspace: info.id, doc: page.id, row: page.kind === 'database' ? row : null } : null
  const fail = (e: unknown) => toast.error(t('error.generic', { message: String(e) }))
  useCommand(
    'renamePage',
    page && !readOnly && (() => {
      const input = document.querySelector<HTMLInputElement>('[data-region="main"] [data-testid="note-title"]')
      input?.focus()
      input?.select()
    }),
  )
  useCommand('copyLink', route && (() => void navigator.clipboard.writeText(externalLink(host.platform, route)).then(() => toast.success(t('tree.linkCopied')), fail)))
  useCommand('openInWindow', route && (() => void host.openWindow(formatRoute(route)).catch(fail)))
  useCommand(
    'trashPage',
    page && !readOnly && (() => {
      trashNode(doc, page.id)
      open(null)
    }),
  )
  return null
}

/** 外觀、說明：哪裡都做得到的指令。 */
function GlobalCommands() {
  const { registry } = useHost()
  const { doc, tree } = useWorkspace()
  const open = useNav((s) => s.open)
  const readOnly = useReadOnly()
  const { mode, setMode } = useTheme()
  useCommand('themeLight', mode !== 'light' && (() => setMode('light')))
  useCommand('themeDark', mode !== 'dark' && (() => setMode('dark')))
  useCommand('themeSystem', mode !== 'system' && (() => setMode('system')))
  // 「開始使用」：已經有就打開，刪掉了就再建一篇
  const welcome = findWelcomePage(tree)
  useCommand('welcome', (welcome || !readOnly) && (() => (welcome ? open(welcome.id) : void addWelcomePage(registry, doc).then(open))))
  return null
}

/** 剛建立的工作區：放一篇「開始使用」並打開。 */
function WelcomeSeeder() {
  const { registry } = useHost()
  const { doc, info } = useWorkspace()
  const open = useNav((s) => s.open)
  useEffect(() => {
    if (!needsWelcome.delete(info.id)) return
    void addWelcomePage(registry, doc).then(open)
  }, [registry, doc, info.id, open])
  return null
}

function Shell({ ext }: { ext: AppExtensions }) {
  const { host, registry, presence } = useHost()
  const t = useT()
  usePresenceUserSync()
  const [list, setList] = useState<WorkspaceInfo[]>([])
  const [ws, setWs] = useState<WorkspaceInfo | null>(null)
  const [error, setError] = useState<string | null>(null)
  // 手機版面（窄螢幕）：側欄是抽屜、頁面頂端多一列按鈕，版面只佔螢幕鍵盤上方看得到的高度
  const mobile = useIsMobile()
  useVisualViewport(mobile)

  /** 網址記的是哪個工作區；換工作區的途中是 null（這段時間不寫網址）。 */
  const routeWs = useRef<string | null>(null)

  /** 把目前開著的頁面寫進網址。push：上一頁可以回到現在這頁；replace：取代現在這筆。 */
  const writeUrl = useCallback((how: 'push' | 'replace' | 'auto') => {
    const id = routeWs.current
    if (!id) return
    const { current, row, rowPeek } = useNav.getState()
    const hash = formatRoute({ workspace: id, doc: current, row })
    // 資料列是彈窗還是整頁不在網址裡，記在 history.state（上一頁、重新整理時維持原樣）
    const peek = !!row && rowPeek
    if (location.hash === hash) {
      if (historyPeek() !== peek || !hasHistoryIndex()) writeHistory(false, peek, hash)
      return
    }
    const old = parseRoute(location.hash)
    // 自動：從一頁換到另一頁（或點開、關掉資料列）才留下上一頁；從「沒開任何頁面」到開了一頁（例如開啟時回到上次那頁）用取代
    const push = how === 'push' || (how === 'auto' && old !== null && old.workspace === id && old.doc !== null)
    writeHistory(push, peek, hash)
  }, [])

  const openWs = useCallback(
    async (w: WorkspaceInfo, route: Route | null = null, how: 'push' | 'replace' = 'push') => {
      routeWs.current = null
      presence.clear()
      registry.clear()
      useNav.setState({ current: null, renaming: null, expanded: new Set(), row: null, rowPeek: false })
      await host.openWorkspace(w.id)
      localStorage.setItem(LAST_WS_KEY, w.id)
      if (route?.workspace === w.id && route.doc) useNav.setState({ current: route.doc, row: route.row, rowPeek: !!route.row && historyPeek() })
      routeWs.current = w.id
      writeUrl(how)
      setWs(w)
    },
    [host, registry, presence, writeUrl],
  )

  useEffect(() => {
    void (async () => {
      try {
        let all = await host.listWorkspaces()
        if (all.length === 0) {
          const w = await host.createWorkspace(t('workspace.default'))
          needsWelcome.add(w.id)
          all = [w]
        }
        setList(all)
        // 網址指定了工作區（重新整理、新分頁、新視窗、外部連結）就開那個，不然開上次的
        const route = parseRoute(location.hash)
        initNavHistory()
        const last = localStorage.getItem(LAST_WS_KEY)
        const target = all.find((w) => w.id === route?.workspace) ?? all.find((w) => w.id === last) ?? all[0]!
        await openWs(target, route, 'replace')
      } catch (e) {
        setError(String(e))
      }
    })()
  }, [host, t, openWs])

  // 開的頁面變了 → 寫進網址
  useEffect(
    () =>
      useNav.subscribe((s, p) => {
        if (s.current !== p.current || s.row !== p.row || s.rowPeek !== p.rowPeek) writeUrl('auto')
      }),
    [writeUrl],
  )

  // 網址變了（上一頁 / 下一頁、手動改網址、桌面版別的視窗換了工作區或外部連結）→ 開那一頁
  useEffect(() => {
    const follow = () => {
      syncNavHistory()
      const r = parseRoute(location.hash)
      if (!r || !routeWs.current) return
      if (r.workspace !== routeWs.current) {
        void host.listWorkspaces().then((all) => {
          const w = all.find((x) => x.id === r.workspace)
          if (w && routeWs.current && routeWs.current !== w.id) {
            setList(all)
            void openWs(w, r, 'replace')
          }
        })
        return
      }
      const s = useNav.getState()
      const rowPeek = !!r.row && historyPeek()
      if (s.current !== r.doc || s.row !== r.row || s.rowPeek !== rowPeek) useNav.setState({ current: r.doc, row: r.row, rowPeek })
    }
    addEventListener('popstate', follow)
    addEventListener('hashchange', follow)
    const off = host.onNavigate?.((hash) => {
      if (location.hash !== hash) location.hash = hash
    })
    return () => {
      removeEventListener('popstate', follow)
      removeEventListener('hashchange', follow)
      off?.()
    }
  }, [host, openWs])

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
        needsWelcome.add(w.id)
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
          // 這個工作區的 AI 對話（只存在這台裝置）一起刪掉
          await deleteWorkspaceChats(ws.id).catch((e) => console.warn('[ai] 刪除對話失敗', e))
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
        <div className={mobile ? 'sd-mobile flex overflow-hidden' : 'flex h-screen overflow-hidden'} data-region="app" data-layout={mobile ? 'mobile' : 'desktop'}>
          <Sidebar header={header} footer={ext.sidebarFooter} />
          <main className="flex min-w-0 flex-1 flex-col" data-region="main">
            {mobile && <MobileBar />}
            <ReadOnlyBanner />
            <PageFindBar />
            <div className="min-h-0 flex-1" {...{ [FIND_SCOPE]: '' }}>
              <MainPane ext={ext} />
            </div>
            {mobile && <MobileEditBar />}
          </main>
          <AiPanel />
        </div>
        <QuickSwitcher />
        <AiQuick />
        <AiCommands />
        <SearchDialog />
        <CommandPalette />
        <ShortcutsDialog />
        <CardsDialog />
        <PageCommands />
        <GlobalCommands />
        <WelcomeSeeder />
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
