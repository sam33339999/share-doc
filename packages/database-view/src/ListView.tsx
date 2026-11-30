import type { ViewResult } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { readRow, TITLE_PROP, type ViewDef } from '@share-doc/model'
import { Cell } from './cells'
import { useDb } from './context'

/** 列表檢視：一列一行，標題（點了打開）加上要顯示的欄位（在「欄位」裡勾選；預設只有標題）。 */
export function ListView({ view, result }: { view: ViewDef; result: ViewResult }) {
  const t = useT()
  const { doc, props, openRow } = useDb()
  const shown = props.filter((p) => p.type !== 'title' && !view.hidden.includes(p.id))
  return (
    <div className="min-h-0 flex-1 overflow-auto" data-region="db-list" data-testid="list-view">
      <ul>
        {result.rows.map((id) => {
          const values = readRow(doc, id)
          if (!values) return null
          return (
            <li key={id} className="flex min-h-10 items-center gap-3 border-b px-4 hover:bg-muted/30" data-testid="list-row" data-row-id={id}>
              <button className="min-w-0 flex-1 truncate py-2 text-left text-sm font-medium hover:underline" onClick={() => openRow(id)} data-testid="list-row-title">
                {String(values[TITLE_PROP] ?? '') || t('database.untitled')}
              </button>
              {shown.map((p) => (
                <div key={p.id} className="w-44 max-w-[30%] shrink-0" title={p.name}>
                  <Cell prop={p} rowId={id} values={values} compact />
                </div>
              ))}
            </li>
          )
        })}
      </ul>
      {result.rows.length === 0 && <p className="p-6 text-sm text-muted-foreground">{t('database.noRows')}</p>}
    </div>
  )
}
