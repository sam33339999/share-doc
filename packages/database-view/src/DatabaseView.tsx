import type { DocRegistry, Host } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { addRow, initDatabase, readProps, readViews } from '@share-doc/model'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { BoardView } from './BoardView'
import { CalendarView } from './CalendarView'
import { DbContext, type DatabaseInfo, type DbContextValue } from './context'
import { useLiveDoc, useLiveDocs, useViewQuery } from './hooks'
import { RowPage } from './RowPage'
import { TableView } from './TableView'
import { Toolbar } from './Toolbar'

export interface DatabaseViewProps {
  host: Host
  registry: DocRegistry
  dbId: string
  /** 所有資料庫（relation 的目標可以選）。 */
  databases: DatabaseInfo[]
  /** 標題列（由 app-shell 提供，跟筆記的標題同一個元件）。 */
  header?: ReactNode
  /** 檢視下面（例如反向連結）。 */
  footer?: ReactNode
  /** 一列點開後的正文編輯器。 */
  renderRowBody: (rowId: string) => ReactNode
  /** 打開時要直接點開的資料列（例如從搜尋結果跳過來）。 */
  initialRow?: string | null
  onInitialRowOpened?: () => void
}

const viewKey = (db: string) => `sd:db-view:${db}`

export function DatabaseView({ host, registry, dbId, databases, header, footer, renderRowBody, initialRow, onInitialRowOpened }: DatabaseViewProps) {
  const t = useT()
  const { doc, version } = useLiveDoc(registry, dbId)
  const [viewId, setViewId] = useState<string | null>(() => localStorage.getItem(viewKey(dbId)))
  const [openRowId, setOpenRowId] = useState<string | null>(null)

  useEffect(() => {
    if (initialRow && doc) {
      setOpenRowId(initialRow)
      onInitialRowOpened?.()
    }
  }, [initialRow, doc, onInitialRowOpened])

  useEffect(() => {
    if (doc) initDatabase(doc, { title: t('database.titleProp'), view: t('database.defaultView') })
  }, [doc, t])

  const props = useMemo(() => (doc ? readProps(doc) : []), [doc, version])
  const views = useMemo(() => (doc ? readViews(doc) : []), [doc, version])
  const view = views.find((v) => v.id === viewId) ?? views[0]
  const targetIds = useMemo(() => props.flatMap((p) => (p.type === 'relation' && p.target ? [p.target] : [])), [props])
  const { docs: targets, version: targetVersion } = useLiveDocs(registry, targetIds)
  const { result, error } = useViewQuery(host, registry, dbId, view?.id ?? null, version * 1000 + targetVersion)

  const selectView = (id: string) => {
    setViewId(id)
    localStorage.setItem(viewKey(dbId), id)
  }

  const ctx: DbContextValue | null = doc
    ? {
        host,
        registry,
        dbId,
        doc,
        props,
        targets,
        databases,
        computed: (rowId, propId) => result?.computed[rowId]?.[propId],
        openRow: setOpenRowId,
      }
    : null

  if (!ctx || !view) return <div className="p-8 text-muted-foreground">{t('app.loading')}</div>
  return (
    <DbContext.Provider value={ctx}>
      <div className="flex h-full flex-col" data-region="database" data-testid="database-page">
        {header}
        <Toolbar
          views={views}
          view={view}
          onSelectView={selectView}
          onNewRow={() => setOpenRowId(addRow(ctx.doc))}
          shown={result?.rows.length ?? 0}
          total={result?.total ?? 0}
        />
        {error && <div role="alert" className="px-4 py-2 text-sm text-destructive">{t('error.generic', { message: error })}</div>}
        {result &&
          (view.type === 'board' ? (
            <BoardView view={view} result={result} />
          ) : view.type === 'calendar' ? (
            <CalendarView view={view} result={result} />
          ) : (
            <TableView view={view} result={result} />
          ))}
        {footer && <div className="max-h-[35vh] shrink-0 overflow-auto border-t">{footer}</div>}
        <RowPage rowId={openRowId} onClose={() => setOpenRowId(null)} renderBody={renderRowBody} />
      </div>
    </DbContext.Provider>
  )
}
