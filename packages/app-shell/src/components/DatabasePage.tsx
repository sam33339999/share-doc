import { DatabaseView } from '@share-doc/database-view'
import { MarkdownEditor } from '@share-doc/editor'
import { useT } from '@share-doc/i18n'
import { isInTrash, type TreeNode } from '@share-doc/model'
import { useMemo } from 'react'
import { useHost, useYDoc } from '../host-context'
import { useRowRenameTracking } from '../link-maintenance'
import { useAwareness } from '../presence'
import { useNav } from '../stores'
import { useWorkspace } from '../workspace-context'
import { Backlinks, RowBacklinks } from './Backlinks'
import { Breadcrumbs, TitleInput, TrashBanner, useEditorOptions, useSlashCommands } from './NotePage'

function RowBody({ dbId, rowId }: { dbId: string; rowId: string }) {
  const t = useT()
  const doc = useYDoc(rowId)
  const awareness = useAwareness(rowId, doc)
  const { extension } = useEditorOptions()
  const slash = useSlashCommands()
  if (!doc || !awareness) return <div className="p-6 text-muted-foreground">{t('app.loading')}</div>
  return (
    <>
      <MarkdownEditor key={rowId} text={doc.getText('body')} awareness={awareness} extensions={[extension, slash]} placeholder={t('note.bodyPlaceholder')} />
      <RowBacklinks dbId={dbId} rowId={rowId} />
    </>
  )
}

export function DatabasePage({ node }: { node: TreeNode }) {
  const { host, registry } = useHost()
  const { tree } = useWorkspace()
  const pending = useNav((s) => s.pendingRow)
  useRowRenameTracking(node.id, useYDoc(node.id))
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
      renderRowBody={(rowId) => <RowBody dbId={node.id} rowId={rowId} />}
      initialRow={pending?.db === node.id ? pending.row : null}
      onInitialRowOpened={() => useNav.setState({ pendingRow: null })}
      footer={<Backlinks node={node} className="mx-0 mt-0 mb-4 max-w-none px-6" />}
      header={
        <>
          <TrashBanner node={node} />
          <Breadcrumbs node={node} />
          <div className="px-6 pt-5 pb-2">
            <TitleInput node={node} />
          </div>
        </>
      }
    />
  )
}
