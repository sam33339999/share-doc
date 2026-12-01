import { useT } from '@share-doc/i18n'
import { deleteRow, readRow, setCell, TITLE_PROP } from '@share-doc/model'
import { Button } from '@share-doc/ui-kit/components/button'
import { Dialog, DialogContent, DialogTitle } from '@share-doc/ui-kit/components/dialog'
import { Trash2 } from 'lucide-react'
import type { ReactNode } from 'react'
import { Cell } from './cells'
import { useDb } from './context'

/** 點開一列：上面是欄位，下面是這一列自己的 Markdown 正文（Row Page Doc，ID = rowId）。 */
export function RowPage({ rowId, onClose, renderBody }: { rowId: string | null; onClose: () => void; renderBody: (rowId: string) => ReactNode }) {
  const t = useT()
  const { doc, props, readOnly } = useDb()
  const values = rowId ? readRow(doc, rowId) : null
  return (
    <Dialog open={!!rowId && !!values} onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        className="flex max-h-[90vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl"
        data-testid="row-page"
        // 從搜尋結果打開時，搜尋對話框關閉會把焦點移走；不要因此關掉 Row Page。
        onFocusOutside={(e) => e.preventDefault()}
      >
        {rowId && values && (
          <>
            <div className="flex items-start gap-2 px-6 pt-6">
              <DialogTitle asChild>
                <input
                  className="sd-row-title w-full bg-transparent text-2xl font-bold outline-none placeholder:text-muted-foreground/60"
                  value={String(values[TITLE_PROP] ?? '')}
                  placeholder={t('database.untitled')}
                  onChange={(e) => setCell(doc, rowId, TITLE_PROP, e.target.value)}
                  readOnly={readOnly}
                  data-testid="row-title"
                />
              </DialogTitle>
              {!readOnly && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="mr-6"
                  aria-label={t('database.deleteRow')}
                  onClick={() => {
                    deleteRow(doc, rowId)
                    onClose()
                  }}
                >
                  <Trash2 />
                </Button>
              )}
            </div>
            <div className="grid grid-cols-[160px_1fr] items-center gap-x-2 px-6 py-3 text-sm" data-region="row-properties">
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
            <div className="min-h-48 flex-1 overflow-auto border-t">{renderBody(rowId)}</div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
