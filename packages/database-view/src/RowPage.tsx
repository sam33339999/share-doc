import { useT } from '@share-doc/i18n'
import { deleteRow, readRow, setCell, TITLE_PROP } from '@share-doc/model'
import { Button } from '@share-doc/ui-kit/components/button'
import { Dialog, DialogContent, DialogTitle } from '@share-doc/ui-kit/components/dialog'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { Maximize2, Trash2 } from 'lucide-react'
import type { ReactNode } from 'react'
import { Cell } from './cells'
import { useDb } from './context'

/** 資料列的標題輸入框和刪除按鈕（彈窗和整頁共用）。`actions`：刪除按鈕前面多放的按鈕。 */
export function RowTitle({ rowId, onClose, large, actions, className }: { rowId: string; onClose: () => void; large?: boolean; actions?: ReactNode; className?: string }) {
  const t = useT()
  const { doc, readOnly } = useDb()
  const values = readRow(doc, rowId)
  if (!values) return null
  return (
    <div className={cn('flex items-start gap-2', className)}>
      <input
        className={cn('sd-row-title w-full bg-transparent font-bold outline-none placeholder:text-muted-foreground/60', large ? 'text-3xl' : 'text-2xl')}
        value={String(values[TITLE_PROP] ?? '')}
        placeholder={t('database.untitled')}
        aria-label={t('database.titleProp')}
        onChange={(e) => setCell(doc, rowId, TITLE_PROP, e.target.value)}
        readOnly={readOnly}
        data-testid="row-title"
      />
      {actions}
      {!readOnly && (
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t('database.deleteRow')}
          title={t('database.deleteRow')}
          onClick={() => {
            deleteRow(doc, rowId)
            onClose()
          }}
          data-testid="row-delete"
        >
          <Trash2 />
        </Button>
      )}
    </div>
  )
}

/** 資料列的欄位（標題以外）。 */
export function RowProperties({ rowId, className }: { rowId: string; className?: string }) {
  const { doc, props } = useDb()
  const values = readRow(doc, rowId)
  if (!values) return null
  return (
    <div className={cn('grid grid-cols-[160px_1fr] items-center gap-x-2 text-sm', className)} data-region="row-properties">
      {props
        .filter((p) => p.type !== 'title')
        .map((p) => (
          <div key={p.id} className="contents" data-testid="row-prop">
            <div className="truncate py-1 text-muted-foreground">{p.name}</div>
            <div className="min-w-0 rounded hover:bg-muted/40">
              <Cell prop={p} rowId={rowId} values={values} compact />
            </div>
          </div>
        ))}
    </div>
  )
}

/**
 * 在資料庫裡點開一列（彈窗）：上面是欄位，下面是這一列自己的 Markdown 正文（Row Page Doc，ID = rowId）。
 * 有給 `onExpand` 的話可以展開成整頁（整頁的版面由 app-shell 排，見 DatabaseView 的 `renderRowPage`）。
 */
export function RowPage({ rowId, onClose, renderBody, onExpand }: {
  rowId: string | null
  onClose: () => void
  renderBody: (rowId: string) => ReactNode
  onExpand?: (rowId: string) => void
}) {
  const t = useT()
  const { doc } = useDb()
  const values = rowId ? readRow(doc, rowId) : null
  return (
    <Dialog open={!!rowId && !!values} onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        className="flex max-h-[90vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl"
        data-testid="row-page"
        data-layout="peek"
        // 從搜尋結果打開時，搜尋對話框關閉會把焦點移走；不要因此關掉 Row Page。
        onFocusOutside={(e) => e.preventDefault()}
      >
        {rowId && values && (
          <>
            {/* 右邊留位置給對話框的關閉按鈕 */}
            <DialogTitle className="sr-only">{String(values[TITLE_PROP] ?? '') || t('database.untitled')}</DialogTitle>
            <RowTitle
              rowId={rowId}
              onClose={onClose}
              className="px-6 pt-6 pr-12 max-md:pl-4"
              actions={
                onExpand && (
                  <Button variant="ghost" size="icon-sm" aria-label={t('database.expandRow')} title={t('database.expandRow')} onClick={() => onExpand(rowId)} data-testid="row-expand">
                    <Maximize2 />
                  </Button>
                )
              }
            />
            <RowProperties rowId={rowId} className="px-6 py-3 max-md:px-4" />
            <div className="min-h-48 flex-1 overflow-auto border-t">{renderBody(rowId)}</div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
