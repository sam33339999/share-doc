import { DatabaseView } from '@share-doc/database-view'
import { useT } from '@share-doc/i18n'
import { isInTrash, rowLinkPath, type TreeNode } from '@share-doc/model'
import { useMemo } from 'react'
import { useHost, useYDoc } from '../host-context'
import { useRowRenameTracking } from '../link-maintenance'
import { useAssignmentNotifications } from '../tasks'
import { useDbRows } from '../links'
import { useAwareness } from '../presence'
import { useNav } from '../stores'
import { useWorkspace } from '../workspace-context'
import { AiButton } from './AiChat'
import { Backlinks, RowBacklinks } from './Backlinks'
import { CommentsButton, CommentsPanel } from './CommentsPanel'
import { useCommentsUi, useWorkspaceMembers } from '../comments'
import { EditableMarkdown } from './EditorModes'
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

export function DatabasePage({ node }: { node: TreeNode }) {
  const readOnly = useReadOnly(node.id)
  const { host, registry, presence } = useHost()
  const { tree, doc: workspace } = useWorkspace()
  const row = useNav((s) => (s.current === node.id ? s.row : null))
  const setRow = useNav((s) => s.setRow)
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
      onOpenRowChange={setRow}
      footer={<Backlinks node={node} className="mx-0 mt-0 mb-4 max-w-none px-6" />}
      header={
        <>
          <TrashBanner node={node} />
          <Breadcrumbs node={node} />
          <div className="flex items-center gap-2 px-6 pt-5 pb-2">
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
