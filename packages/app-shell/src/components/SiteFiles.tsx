// HTML 頁面附帶的檔案：上傳一包 zip（HTML + CSS + JS + 圖片…）、看裡面有哪些檔案、點開看原始碼、下載回來。
// 資料結構見 packages/model/src/site.ts。
import { useT } from '@share-doc/i18n'
import { isSiteText, isSiteVendor, writeSite, type Site } from '@share-doc/model'
import { Button } from '@share-doc/ui-kit/components/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@share-doc/ui-kit/components/dialog'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { Download, FileCode, Package, Trash2, Upload } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import type * as Y from 'yjs'
import { useHost } from '../host-context'
import { applySiteZip, formatBytes, readSiteZip, SiteZipError, useSite, zipSite, type SiteZip } from '../site'
import { useReadOnly } from './SyncPanel'

/** 點開看原始碼時最多顯示多少字（函式庫動輒上 MB，全部塞進畫面會卡住）。 */
const VIEW_MAX_CHARS = 200_000

/** 頁面標題列的「檔案」按鈕。 */
export function SiteButton({ docId, doc, text, title }: { docId: string; doc: Y.Doc; text: Y.Text; title: string }) {
  const t = useT()
  const site = useSite(doc)
  const [open, setOpen] = useState(false)
  const count = site ? Object.keys(site.files).length + 1 : 0
  return (
    <>
      <Button variant="ghost" size="sm" className="h-7 gap-1 px-2 text-xs text-muted-foreground" onClick={() => setOpen(true)} data-testid="site-button">
        <Package className="size-3.5" />
        {site ? t('site.buttonCount', { count }) : t('site.button')}
      </Button>
      {open && <SiteDialog onClose={() => setOpen(false)} docId={docId} doc={doc} text={text} title={title} site={site} />}
    </>
  )
}

function SiteDialog({ onClose, docId, doc, text, title, site }: { onClose: () => void; docId: string; doc: Y.Doc; text: Y.Text; title: string; site: Site | null }) {
  const t = useT()
  const { host } = useHost()
  const readOnly = useReadOnly(docId)
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  /** 有好幾個 HTML 的 zip：等使用者選入口。 */
  const [pending, setPending] = useState<{ zip: SiteZip; entry: string } | null>(null)
  const [viewing, setViewing] = useState<string | null>(null)

  const fail = (e: unknown) => toast.error(e instanceof SiteZipError ? t(`site.error.${e.code}`) : t('site.error.failed', { message: e instanceof Error ? e.message : String(e) }))
  const run = async (f: () => Promise<void>) => {
    setBusy(true)
    try {
      await f()
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }
  const apply = (zip: SiteZip, entry: string) =>
    run(async () => {
      const next = await applySiteZip(host, doc, zip, entry)
      setPending(null)
      setViewing(null)
      toast.success(t('site.uploaded', { count: Object.keys(next.files).length + 1 }))
    })
  const pick = (file: File | undefined) => {
    if (!file) return
    void run(async () => {
      const zip = await readSiteZip(new Uint8Array(await file.arrayBuffer()))
      if (zip.candidates.length > 1) setPending({ zip, entry: zip.candidates[0]! })
      else await apply(zip, zip.candidates[0]!)
    })
  }
  const download = () =>
    run(async () => {
      if (!site) return
      const data = await zipSite(host, site, text.toString())
      const url = URL.createObjectURL(new Blob([data as BlobPart], { type: 'application/zip' }))
      const a = document.createElement('a')
      a.href = url
      a.download = `${title.trim() || 'page'}.zip`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 60_000)
    })
  const remove = () => {
    writeSite(doc, null)
    setViewing(null)
    toast.success(t('site.removed'))
  }

  const files = site ? Object.entries(site.files).sort(([a], [b]) => (a < b ? -1 : 1)) : []
  const total = files.reduce((n, [, f]) => n + f.size, 0)
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="flex max-h-[85vh] flex-col sm:max-w-3xl" data-testid="site-dialog">
        <DialogHeader>
          <DialogTitle>{t('site.title')}</DialogTitle>
          <DialogDescription>{t('site.description')}</DialogDescription>
        </DialogHeader>
        <input ref={input} type="file" accept=".zip,application/zip" className="hidden" data-testid="site-input" onChange={(e) => { pick(e.target.files?.[0]); e.target.value = '' }} />
        {pending ? (
          <div className="flex min-h-0 flex-col gap-3" data-testid="site-entry-picker">
            <p className="text-sm">{t('site.pickEntry', { count: pending.zip.candidates.length })}</p>
            <div className="min-h-0 overflow-auto rounded-md border" role="radiogroup">
              {pending.zip.candidates.map((path) => (
                <button
                  key={path}
                  role="radio"
                  aria-checked={pending.entry === path}
                  className={cn('flex w-full items-center gap-2 px-3 py-1.5 text-left font-mono text-xs hover:bg-muted', pending.entry === path && 'bg-primary/10 text-primary')}
                  onClick={() => setPending({ ...pending, entry: path })}
                  data-testid="site-entry-option"
                >
                  <FileCode className="size-3.5 shrink-0" />
                  {path}
                </button>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">{t('site.pickEntryHint')}</p>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => setPending(null)}>{t('common.cancel')}</Button>
              <Button size="sm" disabled={busy} onClick={() => void apply(pending.zip, pending.entry)} data-testid="site-entry-confirm">{t('site.useEntry')}</Button>
            </div>
          </div>
        ) : (
          <>
            {site && (
              <div className="flex min-h-0 flex-1 gap-3">
                <div className={cn('min-h-0 overflow-auto rounded-md border text-xs', viewing ? 'w-2/5' : 'flex-1')} data-testid="site-files">
                  <div className="flex items-center gap-2 border-b bg-muted/50 px-3 py-1.5">
                    <FileCode className="size-3.5 shrink-0" />
                    <span className="truncate font-mono">{site.entry}</span>
                    <span className="ml-auto shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-primary">{t('site.entry')}</span>
                  </div>
                  {files.map(([path, f]) => {
                    const canView = isSiteText(path)
                    return (
                      <button
                        key={path}
                        disabled={!canView}
                        className={cn('flex w-full items-center gap-2 px-3 py-1 text-left', canView && 'hover:bg-muted', viewing === path && 'bg-muted')}
                        onClick={() => setViewing(viewing === path ? null : path)}
                        data-testid="site-file"
                        data-path={path}
                      >
                        <span className="truncate font-mono">{path}</span>
                        {isSiteVendor(path, f.size) && <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-muted-foreground" data-testid="site-vendor">{t('site.vendor')}</span>}
                        <span className="ml-auto shrink-0 text-muted-foreground">{formatBytes(f.size)}</span>
                      </button>
                    )
                  })}
                </div>
                {viewing && site.files[viewing] && <FileSource key={viewing} blobId={site.files[viewing].id} path={viewing} />}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              {site && <span className="text-xs text-muted-foreground" data-testid="site-summary">{t('site.summary', { count: files.length + 1, size: formatBytes(total) })}</span>}
              <span className="flex-1" />
              {site && !readOnly && (
                <Button variant="ghost" size="sm" disabled={busy} onClick={remove} data-testid="site-remove">
                  <Trash2 className="size-3.5" />
                  {t('site.remove')}
                </Button>
              )}
              {site && (
                <Button variant="outline" size="sm" disabled={busy} onClick={() => void download()} data-testid="site-download">
                  <Download className="size-3.5" />
                  {t('site.download')}
                </Button>
              )}
              {!readOnly && (
                <Button size="sm" disabled={busy} onClick={() => input.current?.click()} data-testid="site-upload">
                  <Upload className="size-3.5" />
                  {busy ? t('site.working') : site ? t('site.replace') : t('site.upload')}
                </Button>
              )}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

/** 一個文字檔的原始碼（唯讀）。 */
function FileSource({ blobId, path }: { blobId: string; path: string }) {
  const t = useT()
  const { host } = useHost()
  const [text, setText] = useState<string | null | undefined>(undefined)
  useEffect(() => {
    let alive = true
    void host.getBlob(blobId).then((b) => alive && setText(b ? new TextDecoder().decode(b.data) : null), () => alive && setText(null))
    return () => {
      alive = false
    }
  }, [host, blobId])
  return (
    <div className="flex min-h-0 w-3/5 flex-col rounded-md border" data-testid="site-source" data-path={path}>
      <div className="truncate border-b bg-muted/50 px-3 py-1.5 font-mono text-xs">{path}</div>
      {text === undefined ? (
        <div className="p-3 text-xs text-muted-foreground">{t('app.loading')}</div>
      ) : text === null ? (
        <div className="p-3 text-xs text-muted-foreground">{t('site.fileMissing')}</div>
      ) : (
        <>
          <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-xs whitespace-pre">{text.slice(0, VIEW_MAX_CHARS)}</pre>
          {text.length > VIEW_MAX_CHARS && <div className="border-t px-3 py-1 text-xs text-muted-foreground">{t('site.truncated', { count: VIEW_MAX_CHARS })}</div>}
        </>
      )}
    </div>
  )
}
