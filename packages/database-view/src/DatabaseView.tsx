import type { DocRegistry, Host } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { addRow, initDatabase, peopleMap, readPeople, readProps, readViews, type Person } from '@share-doc/model'
import type * as Y from 'yjs'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { BoardView } from './BoardView'
import { CalendarView } from './CalendarView'
import { GalleryView } from './GalleryView'
import { ListView } from './ListView'
import { DbContext, type DatabaseInfo, type DbContextValue, type WorkspaceMember } from './context'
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
  /**
   * 點開的資料列由外面管理（app-shell 把它放進網址）。沒給 `onOpenRowChange` 的話由這個元件自己記。
   */
  openRow?: string | null
  onOpenRowChange?: (rowId: string | null) => void
  /** Workspace Doc（人員清單）。 */
  workspace: Y.Doc
  /** 目前在線的共編者名稱。 */
  onlineNames?: () => string[]
  /** 工作區的成員（有同步到 Relay 時）。 */
  members?: WorkspaceMember[]
  /** 只能檢視（工作區的 viewer）。 */
  readOnly?: boolean
}

/** 人員清單（人員改名、新增時更新）。 */
function usePeople(workspace: Y.Doc): Person[] {
  const [people, setPeople] = useState(() => readPeople(workspace))
  useEffect(() => {
    const m = peopleMap(workspace)
    const update = () => setPeople(readPeople(workspace))
    update()
    m.observeDeep(update)
    return () => m.unobserveDeep(update)
  }, [workspace])
  return people
}

const NO_MEMBERS: WorkspaceMember[] = []

const viewKey = (db: string) => `sd:db-view:${db}`

export function DatabaseView({
  host, registry, dbId, databases, header, footer, renderRowBody, openRow, onOpenRowChange, workspace, onlineNames, members = NO_MEMBERS, readOnly = false,
}: DatabaseViewProps) {
  const t = useT()
  const { doc, version } = useLiveDoc(registry, dbId)
  const people = usePeople(workspace)
  const [viewId, setViewId] = useState<string | null>(() => localStorage.getItem(viewKey(dbId)))
  const [ownRowId, setOwnRowId] = useState<string | null>(null)
  const openRowId = onOpenRowChange ? (openRow ?? null) : ownRowId
  const setOpenRowId = onOpenRowChange ?? setOwnRowId

  useEffect(() => {
    // 只能檢視時不初始化（會寫入資料，而且會被 Relay 拒絕）
    if (doc && !readOnly) initDatabase(doc, { title: t('database.titleProp'), view: t('database.defaultView') })
  }, [doc, t, readOnly])

  const props = useMemo(() => (doc ? readProps(doc) : []), [doc, version])
  const views = useMemo(() => (doc ? readViews(doc) : []), [doc, version])
  const view = views.find((v) => v.id === viewId) ?? views[0]
  const targetIds = useMemo(() => props.flatMap((p) => (p.type === 'relation' && p.target ? [p.target] : [])), [props])
  const { docs: targets, version: targetVersion } = useLiveDocs(registry, targetIds)
  // 人員改名也要重新查詢（公式、排序、分組用的是名稱）
  const peopleKey = people.map((p) => `${p.id}:${p.name}`).join('|')
  const { result, error } = useViewQuery(host, registry, dbId, view?.id ?? null, `${version}:${targetVersion}:${peopleKey}`)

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
        workspace,
        people,
        onlineNames: onlineNames ?? (() => []),
        members,
        readOnly,
      }
    : null

  if (!ctx || !view) return <div className="p-8 text-muted-foreground">{t('app.loading')}</div>
  return (
    <DbContext.Provider value={ctx}>
      <div className="flex h-full flex-col" data-region="database" data-testid="database-page" data-readonly={readOnly || undefined}>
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
          ) : view.type === 'list' ? (
            <ListView view={view} result={result} />
          ) : view.type === 'gallery' ? (
            <GalleryView view={view} result={result} />
          ) : (
            <TableView view={view} result={result} />
          ))}
        {footer && <div className="max-h-[35vh] shrink-0 overflow-auto border-t">{footer}</div>}
        <RowPage rowId={openRowId} onClose={() => setOpenRowId(null)} renderBody={renderRowBody} />
      </div>
    </DbContext.Provider>
  )
}
