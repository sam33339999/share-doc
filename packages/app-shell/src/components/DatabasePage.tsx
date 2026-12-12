import { DatabaseView, type RowPageParts } from '@share-doc/database-view'
import { useT } from '@share-doc/i18n'
import { ancestors, isInTrash, rowLinkPath, type TreeNode } from '@share-doc/model'
import { ArrowLeft } from 'lucide-react'
import { useMemo, type ReactNode } from 'react'
import { useHost, useYDoc } from '../host-context'
import { useRowRenameTracking } from '../link-maintenance'
import { useAssignmentNotifications } from '../tasks'
import { useDbRows } from '../links'
import { PresenceAvatars, useAwareness } from '../presence'
import { useNav } from '../stores'
import { useWorkspace } from '../workspace-context'
import { AiButton } from './AiChat'
import { Backlinks, RowBacklinks } from './Backlinks'
import { CommentsButton, CommentsPanel } from './CommentsPanel'
import { useCommentsUi, useWorkspaceMembers } from '../comments'
import { EditableMarkdown, ModalEditor, ModeSwitch, SplitEditor, useEditorMode } from './EditorModes'
import { useIsMobile } from '../mobile'
import { ShareButton } from './ShareDialog'
import { HistoryButton } from './VersionHistory'
import { useReadOnly } from './SyncPanel'
import { Breadcrumbs, TitleInput, TrashBanner } from './NotePage'

function RowBody({ dbId, rowId }: { dbId: string; rowId: string }) {
  const t = useT()
  const doc = useYDoc(rowId)
  const awareness = useAwareness(rowId, doc)
  const { tree } = useWorkspace()
  const rows = useDbRows(dbId)
  const dbTitle = tree.get(dbId)?.title.trim() ?? ''
  const rowTitle = rows?.find((r) => r.id === rowId)?.title.trim() ?? ''
  const linkPath = dbTitle && rowTitle ? rowLinkPath(dbTitle, rowTitle) : ''
  const commentsOpen = useCommentsUi((s) => !!s.open[rowId])
  const setCommentsOpen = useCommentsUi((s) => s.setOpen)
  const readOnly = useReadOnly(rowId)
  if (!doc || !awareness) return <div className="p-6 text-muted-foreground">{t('app.loading')}</div>
  // data-doc-id / data-link-path：GIF 時間點連結（跳轉、複製連結）用
  return (
    <div data-doc-id={rowId} data-link-path={linkPath}>
      <div className="flex justify-end gap-2 px-4 pt-1">
        <CommentsButton docId={rowId} doc={doc} />
        <HistoryButton docId={rowId} text={doc.getText('body')} />
      </div>
      {/* 資料列正文固定用混合模式 */}
      <EditableMarkdown key={rowId} docId={rowId} text={doc.getText('body')} awareness={awareness} display="hybrid" placeholder={t('note.bodyPlaceholder')} />
      {/* 資料列的留言面板放在正文下面（右邊沒有位置） */}
      {commentsOpen && (
        <CommentsPanel docId={rowId} doc={doc} readOnly={readOnly} title={linkPath} dbId={dbId} onClose={() => setCommentsOpen(rowId, false)} className="mx-4 my-3 rounded-lg border p-3" />
      )}
      <RowBacklinks dbId={dbId} rowId={rowId} />
    </div>
  )
}

/**
 * 整頁的資料列（從連結、搜尋、通知進來，或在彈窗按了展開）：版面跟筆記頁一樣，四種編輯模式都有；
 * 標題和欄位由 DatabaseView 給（要用資料庫的 context）。
 */
function RowFullPage({ node, rowId, parts }: { node: TreeNode; rowId: string; parts: RowPageParts }) {
  const t = useT()
  const doc = useYDoc(rowId)
  const awareness = useAwareness(rowId, doc)
  const { tree } = useWorkspace()
  const rows = useDbRows(node.id)
  const dbTitle = node.title.trim()
  const rowTitle = rows?.find((r) => r.id === rowId)?.title.trim() ?? ''
  const linkPath = dbTitle && rowTitle ? rowLinkPath(dbTitle, rowTitle) : ''
  const commentsOpen = useCommentsUi((s) => !!s.open[rowId])
  const setCommentsOpen = useCommentsUi((s) => s.setOpen)
  const readOnly = useReadOnly(rowId)
  const [saved, setMode] = useEditorMode(rowId)
  // 手機版面沒有分割模式（跟筆記頁一樣）；留言蓋滿畫面
  const mobile = useIsMobile()
  const mode = mobile && saved === 'split' ? 'hybrid' : saved
  const text = doc?.getText('body') ?? null
  const dbName = node.title || t('note.titlePlaceholder')
  const back = (
    <button
      className="inline-flex max-w-full items-center gap-1 rounded text-muted-foreground hover:text-foreground max-md:py-1 max-md:text-sm"
      onClick={parts.onClose}
      title={t('database.backToDatabase', { name: dbName })}
      aria-label={t('database.backToDatabase', { name: dbName })}
      data-testid="row-back"
    >
      <ArrowLeft className="size-3.5 shrink-0" />
      <span className="truncate">{dbName}</span>
    </button>
  )
  const crumbs = (
    <div className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground" data-region="breadcrumbs">
      {ancestors(tree, node.id).map((p) => (
        <span key={p.id} className="shrink-0">{p.title} /</span>
      ))}
      {back}
    </div>
  )
  const tools = (
    <>
      <CommentsButton docId={rowId} doc={doc} />
      <HistoryButton docId={rowId} text={text} />
      <AiButton />
      <PresenceAvatars awareness={awareness} />
      <ModeSwitch mode={mode} onChange={setMode} />
    </>
  )
  const comments = commentsOpen && doc && (
    <CommentsPanel docId={rowId} doc={doc} readOnly={readOnly} title={linkPath} dbId={node.id} onClose={() => setCommentsOpen(rowId, false)} className={mobile ? 'sd-mobile-sheet overflow-auto px-4 py-3' : 'w-80 shrink-0 overflow-auto border-l px-4 py-3'} />
  )
  const loading = <div className="flex-1 p-8 text-muted-foreground">{t('app.loading')}</div>
  // data-doc-id / data-link-path：GIF 時間點連結（跳轉、複製連結）用
  const shell = (children: ReactNode) => (
    <div className="flex h-full flex-col" data-region="row" data-testid="row-page" data-layout="page" data-doc-id={rowId} data-link-path={linkPath}>
      <TrashBanner node={node} />
      {children}
    </div>
  )
  if (mode === 'split') {
    // 分割模式：標題和欄位固定在上面，下面左右兩欄各自捲動
    return shell(
      <>
        <div className="flex items-center gap-3 px-6 pt-3 max-md:px-4">
          <div className="min-w-0 flex-1">{crumbs}</div>
          {tools}
        </div>
        <div className="max-h-[40vh] shrink-0 overflow-auto px-6 pt-2 pb-2 max-md:px-4">
          {parts.title}
          <div className="pt-2">{parts.properties}</div>
        </div>
        <div className="flex min-h-0 flex-1 border-t">
          {text && awareness ? <SplitEditor docId={rowId} text={text} awareness={awareness} placeholder={t('note.bodyPlaceholder')} /> : loading}
          {comments}
        </div>
      </>,
    )
  }
  return shell(
    <div className="flex min-h-0 flex-1">
      <div className="min-h-0 min-w-0 flex-1 overflow-auto">
        {/* 手機版面：「回到資料庫」自己一列（不然會被右邊的按鈕擠到看不見），按鈕在下一列 */}
        <div className="sticky top-0 z-10 flex items-center gap-3 bg-background/80 px-4 pt-2 backdrop-blur max-md:flex-wrap max-md:justify-end max-md:gap-x-1 max-md:gap-y-1 max-md:px-2 max-md:pb-1" data-region="page-tools">
          <div className="min-w-0 flex-1 pl-4 max-md:basis-full max-md:pl-2">{crumbs}</div>
          {tools}
        </div>
        <div className="mx-auto max-w-[820px] px-8 pt-6 max-md:px-4 max-md:pt-3">
          {parts.title}
          <div className="pt-3 pb-2">{parts.properties}</div>
        </div>
        <div className="border-t">
          {text && awareness ? <ModalEditor docId={rowId} text={text} awareness={awareness} mode={mode} placeholder={t('note.bodyPlaceholder')} /> : loading}
        </div>
        <RowBacklinks dbId={node.id} rowId={rowId} />
      </div>
      {comments}
    </div>,
  )
}

export function DatabasePage({ node }: { node: TreeNode }) {
  const readOnly = useReadOnly(node.id)
  const { host, registry, presence } = useHost()
  const { tree, doc: workspace } = useWorkspace()
  const row = useNav((s) => (s.current === node.id ? s.row : null))
  const rowPeek = useNav((s) => s.rowPeek)
  const mobile = useIsMobile()
  const setRow = useNav((s) => s.setRow)
  const peekRow = useNav((s) => s.peekRow)
  const expandRow = useNav((s) => s.expandRow)
  const dbDoc = useYDoc(node.id)
  useRowRenameTracking(node.id, dbDoc)
  useAssignmentNotifications(node.id, dbDoc)
  const members = useWorkspaceMembers()
  const databases = useMemo(
    () =>
      [...tree.values()]
        .filter((n) => n.kind === 'database' && !isInTrash(tree, n.id))
        .map((n) => ({ id: n.id, title: n.title || '—' })),
    [tree],
  )
  return (
    <DatabaseView
      host={host}
      registry={registry}
      dbId={node.id}
      databases={databases}
      workspace={workspace}
      onlineNames={() => presence.onlineUsers().map((u) => u.name)}
      members={members}
      readOnly={readOnly}
      renderRowBody={(rowId) => <RowBody dbId={node.id} rowId={rowId} />}
      openRow={row}
      // 在資料庫裡點開的是彈窗；從連結、搜尋進來（useNav.openRow）或按了展開的是整頁
      onOpenRowChange={(id) => (id && !row ? peekRow(id) : setRow(id))}
      // 手機版面：一律整頁（彈窗裡沒有鍵盤上方的編輯按鈕，也沒比整頁多看到什麼）
      rowLayout={rowPeek && !mobile ? 'peek' : 'page'}
      onExpandRow={expandRow}
      renderRowPage={(rowId, parts) => <RowFullPage key={rowId} node={node} rowId={rowId} parts={parts} />}
      footer={<Backlinks node={node} className="mx-0 mt-0 mb-4 max-w-none px-6 max-md:px-4" />}
      header={
        <>
          <TrashBanner node={node} />
          <Breadcrumbs node={node} />
          <div className="flex items-center gap-2 px-6 pt-5 pb-2 max-md:px-4 max-md:pt-3">
            <div className="min-w-0 flex-1">
              <TitleInput node={node} />
            </div>
            <AiButton />
            <ShareButton node={node} />
          </div>
        </>
      }
    />
  )
}
