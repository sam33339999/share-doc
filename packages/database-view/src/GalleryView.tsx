import type { ViewResult } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { readRow, TITLE_PROP, type ViewDef } from '@share-doc/model'
import { ImageOff } from 'lucide-react'
import { Cell } from './cells'
import { useDb } from './context'
import { useBlobUrl } from './files'

function Cover({ blobId }: { blobId: string | undefined }) {
  const url = useBlobUrl(blobId)
  // 沒有封面的卡片也留同樣的高度，整排對齊
  if (!blobId) return <div className="aspect-[16/10] border-b bg-muted/30" data-testid="gallery-cover-empty" />
  return (
    <div className="flex aspect-[16/10] items-center justify-center overflow-hidden border-b bg-muted/40" data-testid="gallery-cover">
      {url ? <img src={url} alt="" className="size-full object-cover" /> : <ImageOff className="size-6 text-muted-foreground/50" />}
    </div>
  )
}

/** 相簿檢視：卡片（封面、標題、要顯示的欄位）。封面在「封面」裡選：正文的第一張圖、某個檔案欄位的第一張圖，或不顯示。 */
export function GalleryView({ view, result }: { view: ViewDef; result: ViewResult }) {
  const t = useT()
  const { doc, props, openRow } = useDb()
  const shown = props.filter((p) => p.type !== 'title' && !view.hidden.includes(p.id))
  return (
    <div className="min-h-0 flex-1 overflow-auto p-4" data-region="db-gallery" data-testid="gallery-view">
      <div className="grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-3">
        {result.rows.map((id) => {
          const values = readRow(doc, id)
          if (!values) return null
          return (
            <div key={id} className="flex flex-col overflow-hidden rounded-lg border bg-card shadow-xs" data-testid="gallery-card" data-row-id={id}>
              {view.cover && (
                <button className="block" onClick={() => openRow(id)} tabIndex={-1} aria-hidden>
                  <Cover blobId={result.covers?.[id]} />
                </button>
              )}
              <button className="truncate px-3 pt-2 pb-1 text-left text-sm font-medium hover:underline" onClick={() => openRow(id)} data-testid="gallery-title">
                {String(values[TITLE_PROP] ?? '') || t('database.untitled')}
              </button>
              {shown.map((p) => (
                <div key={p.id} className="px-1 pb-1 text-sm" title={p.name}>
                  <Cell prop={p} rowId={id} values={values} compact />
                </div>
              ))}
            </div>
          )
        })}
      </div>
      {result.rows.length === 0 && <p className="text-sm text-muted-foreground">{t('database.noRows')}</p>}
    </div>
  )
}
