// file / image 欄位：檔案存成 blob（跟圖片一樣透過 Relay 同步），儲存格裡記檔名、類型、大小。
// image 欄位只收圖片，儲存格直接顯示縮圖（file 欄位顯示檔名）。
// 每個檔案顯示同步狀態：已同步、等待上傳、在 Relay 上（打開時下載）、找不到、只在這台。
import type { BlobStatus, Host } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { fileEntries, MAX_FILE_BYTES, readRow, setCell, type FileEntry, type PropDef } from '@share-doc/model'
import { Button } from '@share-doc/ui-kit/components/button'
import { Popover, PopoverContent, PopoverTrigger } from '@share-doc/ui-kit/components/popover'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { CloudOff, CloudUpload, Download, File as FileIcon, FileImage, Paperclip, Plus, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import { useDb } from './context'

// ── 同步狀態：所有顯示中的檔案合併成一次查詢，每 3 秒更新 ──

class StatusWatcher {
  private watched = new Map<symbol, string[]>()
  private status = new Map<string, BlobStatus>()
  private listeners = new Set<() => void>()
  private timer: ReturnType<typeof setInterval> | null = null
  private version = 0

  constructor(private readonly host: Host) {}

  watch(ids: string[]): () => void {
    const key = Symbol()
    this.watched.set(key, ids)
    void this.refresh()
    this.timer ??= setInterval(() => void this.refresh(), 3000)
    return () => {
      this.watched.delete(key)
      if (!this.watched.size && this.timer) {
        clearInterval(this.timer)
        this.timer = null
      }
    }
  }

  async refresh() {
    const ids = [...new Set([...this.watched.values()].flat())]
    if (!ids.length) return
    const r = await this.host.blobStatus(ids).catch(() => null)
    if (!r) return
    let changed = false
    for (const [id, s] of Object.entries(r)) {
      if (this.status.get(id) !== s) {
        this.status.set(id, s)
        changed = true
      }
    }
    if (changed) {
      this.version++
      this.listeners.forEach((l) => l())
    }
  }

  subscribe = (l: () => void) => {
    this.listeners.add(l)
    return () => this.listeners.delete(l)
  }
  snapshot = () => this.version
  get(id: string) {
    return this.status.get(id)
  }
}

const watchers = new WeakMap<Host, StatusWatcher>()
function watcherOf(host: Host) {
  let w = watchers.get(host)
  if (!w) watchers.set(host, (w = new StatusWatcher(host)))
  return w
}

function useBlobStatus(ids: string[]): (id: string) => BlobStatus | undefined {
  const { host } = useDb()
  const w = watcherOf(host)
  const key = ids.join(',')
  useEffect(() => (key ? w.watch(key.split(',')) : undefined), [w, key])
  useSyncExternalStore(w.subscribe, w.snapshot)
  return (id) => w.get(id)
}

/** 新增檔案後馬上更新狀態（上傳可能已經完成）。 */
function refreshStatus(host: Host) {
  void watcherOf(host).refresh()
}

function StatusIcon({ status }: { status: BlobStatus | undefined }) {
  const t = useT()
  if (!status || status === 'synced' || status === 'local') return null
  const label = t(`database.fileStatus.${status}`)
  const Icon = status === 'pending' ? CloudUpload : CloudOff
  return (
    <span title={label} aria-label={label} className={cn('shrink-0', status === 'missing' ? 'text-destructive' : 'text-muted-foreground')} data-testid="file-status-icon">
      <Icon className="size-3.5" />
    </span>
  )
}

/** 圖片的縮圖（從 Host 取 blob，做成 object URL）。 */
export function useBlobUrl(id: string | null | undefined): string | null {
  const { host } = useDb()
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!id) return
    let alive = true
    let made: string | null = null
    void host.getBlob(id).then((b) => {
      if (!alive || !b) return
      made = URL.createObjectURL(new Blob([b.data as BlobPart], { type: b.mime }))
      setUrl(made)
    })
    return () => {
      alive = false
      setUrl(null)
      if (made) URL.revokeObjectURL(made)
    }
  }, [host, id])
  return url
}

function formatSize(n: number) {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

async function download(host: Host, f: FileEntry) {
  const b = await host.getBlob(f.id)
  if (!b) throw new Error(f.name)
  const url = URL.createObjectURL(new Blob([b.data as BlobPart], { type: b.mime || f.mime }))
  const a = document.createElement('a')
  a.href = url
  a.download = f.name || f.id
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

function FileRow({ f, status, onRemove }: { f: FileEntry; status: BlobStatus | undefined; onRemove: () => void }) {
  const t = useT()
  const { host } = useDb()
  const isImage = f.mime.startsWith('image/')
  const thumb = useBlobUrl(isImage && status !== 'missing' ? f.id : null)
  return (
    <li className="flex items-center gap-2 rounded px-1 py-1 hover:bg-muted/60" data-testid="file-item">
      {thumb ? (
        <img src={thumb} alt="" className="size-8 shrink-0 rounded object-cover" />
      ) : (
        <span className="flex size-8 shrink-0 items-center justify-center rounded bg-muted text-muted-foreground">
          {isImage ? <FileImage className="size-4" /> : <FileIcon className="size-4" />}
        </span>
      )}
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm" title={f.name}>
          {f.name}
        </div>
        <div className="text-xs text-muted-foreground">
          {formatSize(f.size)} · <span data-testid="file-status">{status ? t(`database.fileStatus.${status}`) : '…'}</span>
        </div>
      </div>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={t('database.download')}
        disabled={status === 'missing'}
        onClick={() => download(host, f).catch(() => toast.error(t('database.downloadFailed', { name: f.name })))}
        data-testid="file-download"
      >
        <Download />
      </Button>
      <Button variant="ghost" size="icon-xs" aria-label={t('database.remove')} onClick={onRemove} data-testid="file-remove">
        <Trash2 />
      </Button>
    </li>
  )
}

function Thumb({ f, missing }: { f: FileEntry; missing: boolean }) {
  const url = useBlobUrl(missing ? null : f.id)
  return url ? (
    <img src={url} alt={f.name} title={f.name} className="size-7 shrink-0 rounded border object-cover" data-testid="image-thumb" />
  ) : (
    <span className="flex size-7 shrink-0 items-center justify-center rounded border bg-muted text-muted-foreground" title={f.name} data-testid="image-thumb">
      <FileImage className="size-3.5" />
    </span>
  )
}

/** image 欄位在儲存格裡的樣子：一排縮圖（唯讀的儲存格、看板卡片也用）。 */
export function ImageThumbs({ value, className }: { value: unknown; className?: string }) {
  const files = fileEntries(value)
  const statusOf = useBlobStatus(files.map((f) => f.id))
  return (
    <span className={cn('flex flex-wrap items-center gap-1', className)}>
      {files.map((f) => (
        <Thumb key={f.id} f={f} missing={statusOf(f.id) === 'missing'} />
      ))}
    </span>
  )
}

export function FileCell({ prop, rowId, value }: { prop: PropDef; rowId: string; value: unknown }) {
  const t = useT()
  const { doc, host } = useDb()
  const images = prop.type === 'image'
  const files = fileEntries(value)
  const statusOf = useBlobStatus(files.map((f) => f.id))
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)

  const add = async (list: FileList | null) => {
    if (!list?.length) return
    setBusy(true)
    const added: FileEntry[] = []
    try {
      for (const file of [...list]) {
        if (file.size > MAX_FILE_BYTES) {
          toast.error(t('database.fileTooLarge', { name: file.name, max: formatSize(MAX_FILE_BYTES) }))
          continue
        }
        const mime = file.type || 'application/octet-stream'
        if (images && !mime.startsWith('image/')) {
          toast.error(t('database.notImage', { name: file.name }))
          continue
        }
        const ref = await host.putBlob(new Uint8Array(await file.arrayBuffer()), mime)
        added.push({ id: ref.id, name: file.name, mime, size: file.size })
      }
    } catch (e) {
      toast.error(t('note.uploadFailed', { message: String(e) }))
    } finally {
      setBusy(false)
    }
    if (added.length) {
      // 重新讀一次，避免上傳期間別人（或自己）改過這一格
      const current = fileEntries(readRow(doc, rowId)?.[prop.id])
      setCell(doc, rowId, prop.id, [...current, ...added.filter((a) => !current.some((c) => c.id === a.id))])
      refreshStatus(host)
    }
  }

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button className="flex min-h-8 w-full flex-wrap items-center gap-1 px-2 py-1 text-left" data-testid={`cell-${prop.id}`}>
          {images ? (
            <ImageThumbs value={value} />
          ) : files.map((f) => (
            <span key={f.id} className="inline-flex max-w-full items-center gap-1 truncate rounded bg-muted px-1.5 py-0.5 text-xs" data-testid="file-chip">
              <Paperclip className="size-3 shrink-0" />
              <span className="truncate">{f.name}</span>
              <StatusIcon status={statusOf(f.id)} />
            </span>
          ))}
          {images && files.map((f) => <StatusIcon key={f.id} status={statusOf(f.id)} />)}
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-80 p-2" align="start" data-testid="file-popover">
        {files.length > 0 ? (
          <ul className="mb-2 flex flex-col">
            {files.map((f) => (
              <FileRow key={f.id} f={f} status={statusOf(f.id)} onRemove={() => setCell(doc, rowId, prop.id, files.filter((x) => x.id !== f.id))} />
            ))}
          </ul>
        ) : (
          <p className="mb-2 px-1 text-sm text-muted-foreground">{t(images ? 'database.noImages' : 'database.noFiles')}</p>
        )}
        <input ref={input} type="file" multiple accept={images ? 'image/*' : undefined} className="hidden" onChange={(e) => void add(e.target.files).finally(() => (e.target.value = ''))} data-testid="file-input" />
        <Button variant="outline" size="sm" className="w-full" disabled={busy} onClick={() => input.current?.click()} data-testid="file-add">
          <Plus /> {busy ? t('database.uploading') : t(images ? 'database.addImages' : 'database.addFiles')}
        </Button>
      </PopoverContent>
    </Popover>
  )
}

