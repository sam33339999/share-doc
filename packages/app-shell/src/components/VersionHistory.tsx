// 版本歷史：筆記和資料列正文以前的樣子（這台裝置自己存的，見 docs/architecture.md 4.4）。
// 看某個版本的內容、跟目前的內容比較，還原（還原前先把目前的內容存成一個版本）、命名、刪除，或手動存一個版本。
import type { VersionKind, VersionMeta } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { diffLines, diffStats, setTextTo, type DiffLine } from '@share-doc/model'
import { MarkdownPreview } from '@share-doc/editor'
import { Button } from '@share-doc/ui-kit/components/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@share-doc/ui-kit/components/dialog'
import { History, Pencil, RotateCcw, Save, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import type * as Y from 'yjs'
import { useCommand } from '../commands'
import { useEditorSetup } from '../editor-setup'
import { useHost } from '../host-context'
import { useText } from './EditorModes'
import { PromptDialog } from './PromptDialog'
import { useReadOnly } from './SyncPanel'

const CURRENT = 'current'
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** 頁面標題列的「版本歷史」按鈕。 */
export function HistoryButton({ docId, text, className, renderContent }: {
  docId: string
  text: Y.Text | null
  className?: string
  /** 怎麼顯示某個版本的內容；預設當成 Markdown 顯示（HTML 頁面改成放進沙盒）。 */
  renderContent?: (text: string) => React.ReactNode
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  useCommand('history', !!text && (() => setOpen(true)))
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        className={`h-7 gap-1 px-2 text-xs ${className ?? ''}`}
        onClick={() => setOpen(true)}
        disabled={!text}
        data-testid="history-button"
      >
        <History className="size-3.5" />
        {t('history.button')}
      </Button>
      {text && open && <VersionHistoryDialog open={open} onClose={() => setOpen(false)} docId={docId} text={text} renderContent={renderContent} />}
    </>
  )
}

function formatTime(ms: number) {
  return new Date(ms).toLocaleString(undefined, { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function DiffView({ lines }: { lines: DiffLine[] }) {
  const t = useT()
  if (!lines.some((l) => l.type !== 'same')) return <p className="p-4 text-sm text-muted-foreground">{t('history.noChanges')}</p>
  return (
    <pre className="m-0 overflow-auto p-0 font-mono text-[13px] leading-6" data-testid="history-diff">
      {lines.map((l, i) => (
        <div
          key={i}
          data-diff={l.type}
          className={
            l.type === 'add'
              ? 'bg-emerald-500/15 text-emerald-900 dark:text-emerald-200'
              : l.type === 'del'
                ? 'bg-red-500/15 text-red-900 line-through decoration-red-500/40 dark:text-red-200'
                : 'text-muted-foreground'
          }
        >
          <span className="inline-block w-6 select-none text-center opacity-60">{l.type === 'add' ? '+' : l.type === 'del' ? '−' : ' '}</span>
          <span className="whitespace-pre-wrap break-words">{l.text || ' '}</span>
        </div>
      ))}
    </pre>
  )
}

export function VersionHistoryDialog({ open, onClose, docId, text, renderContent }: {
  open: boolean
  onClose: () => void
  docId: string
  text: Y.Text
  renderContent?: (text: string) => React.ReactNode
}) {
  const t = useT()
  const { host, registry } = useHost()
  const { preview } = useEditorSetup()
  const readOnly = useReadOnly(docId)
  const current = useText(text)
  const [versions, setVersions] = useState<VersionMeta[] | null>(null)
  const [selected, setSelected] = useState<string>(CURRENT)
  const [content, setContent] = useState<string | null>(null)
  const [view, setView] = useState<'diff' | 'content'>('diff')
  const [naming, setNaming] = useState(false)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const list = await host.listVersions(docId)
      setVersions(list)
      return list
    } catch (e) {
      toast.error(message(e))
      setVersions([])
      return []
    }
  }, [host, docId])

  useEffect(() => {
    if (!open) return
    setSelected(CURRENT)
    void load().then((list) => list[0] && setSelected(list[0].id))
  }, [open, load])

  useEffect(() => {
    if (selected === CURRENT) {
      setContent(null)
      return
    }
    let alive = true
    setContent(null)
    void host.getVersion(selected).then((v) => alive && setContent(v?.text ?? ''))
    return () => {
      alive = false
    }
  }, [host, selected])

  const meta = versions?.find((v) => v.id === selected) ?? null
  const shown = selected === CURRENT ? current : content
  const diff = useMemo(() => (shown === null || selected === CURRENT ? null : diffLines(shown, current)), [shown, current, selected])
  const stats = diff ? diffStats(diff) : null
  const kindLabel = (k: VersionKind) => t(`history.kind.${k}`)

  const run = async (f: () => Promise<void>) => {
    setBusy(true)
    try {
      await f()
    } catch (e) {
      toast.error(message(e))
    } finally {
      setBusy(false)
    }
  }

  const saveNow = () =>
    run(async () => {
      await registry.flush()
      const m = await host.saveVersion(docId, 'manual')
      await load()
      if (m) setSelected(m.id)
      toast.success(t('history.saved'))
    })

  const restore = () =>
    run(async () => {
      if (content === null || !meta) return
      await registry.flush()
      await host.saveVersion(docId, 'restore')
      setTextTo(text, content)
      await registry.flush()
      toast.success(t('history.restored', { time: formatTime(meta.time) }))
      onClose()
    })

  const rename = (name: string) =>
    run(async () => {
      if (!meta) return
      await host.renameVersion(meta.id, name)
      await load()
    })

  const remove = () =>
    run(async () => {
      if (!meta) return
      await host.deleteVersion(meta.id)
      const list = await load()
      setSelected(list[0]?.id ?? CURRENT)
    })

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="flex h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-5xl" data-testid="history-dialog">
        <DialogHeader className="border-b px-5 py-3">
          <DialogTitle>{t('history.title')}</DialogTitle>
          <DialogDescription className="text-xs">{t('history.description')}</DialogDescription>
        </DialogHeader>
        {/* 手機版面：版本清單在上、內容在下 */}
        <div className="grid min-h-0 flex-1 grid-cols-[260px_1fr] max-md:grid-cols-1 max-md:grid-rows-[minmax(0,2fr)_minmax(0,3fr)]">
          <div className="flex min-h-0 flex-col border-r max-md:border-r-0 max-md:border-b">
            <div className="border-b p-2">
              <Button size="sm" variant="outline" className="w-full gap-1" disabled={busy} onClick={saveNow} data-testid="history-save">
                <Save className="size-3.5" />
                {t('history.saveNow')}
              </Button>
            </div>
            <ul className="min-h-0 flex-1 overflow-auto p-1 text-sm" data-testid="history-list">
              <li>
                <button
                  className={`w-full rounded px-2 py-1.5 text-left hover:bg-muted ${selected === CURRENT ? 'bg-muted font-medium' : ''}`}
                  onClick={() => setSelected(CURRENT)}
                  data-testid="history-current"
                >
                  {t('history.current')}
                </button>
              </li>
              {versions?.map((v) => (
                <li key={v.id}>
                  <button
                    className={`w-full rounded px-2 py-1.5 text-left hover:bg-muted ${selected === v.id ? 'bg-muted' : ''}`}
                    onClick={() => setSelected(v.id)}
                    data-testid="history-item"
                    data-kind={v.kind}
                    aria-current={selected === v.id || undefined}
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <span className={selected === v.id ? 'font-medium' : ''}>{formatTime(v.time)}</span>
                      <span className="shrink-0 text-[11px] text-muted-foreground">{kindLabel(v.kind)}</span>
                    </div>
                    {v.name && <div className="truncate text-xs text-primary" data-testid="history-item-name">{v.name}</div>}
                    <div className="text-[11px] text-muted-foreground">{t('history.size', { count: v.size })}</div>
                  </button>
                </li>
              ))}
              {versions && !versions.length && <li className="px-2 py-3 text-xs text-muted-foreground" data-testid="history-empty">{t('history.empty')}</li>}
            </ul>
          </div>
          <div className="flex min-h-0 flex-col">
            <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
              {selected !== CURRENT && (
                <div className="inline-flex rounded-md border p-0.5 text-xs" role="tablist">
                  {(['diff', 'content'] as const).map((v) => (
                    <button
                      key={v}
                      role="tab"
                      aria-selected={view === v}
                      className={`rounded px-2 py-0.5 ${view === v ? 'bg-muted font-medium' : 'text-muted-foreground'}`}
                      onClick={() => setView(v)}
                      data-testid={`history-view-${v}`}
                    >
                      {t(`history.view.${v}`)}
                    </button>
                  ))}
                </div>
              )}
              {stats && (
                <span className="text-xs text-muted-foreground" data-testid="history-stats">
                  {t('history.stats', { added: stats.added, removed: stats.removed })}
                </span>
              )}
              <div className="ml-auto flex items-center gap-1">
                {meta && (
                  <>
                    <Button size="sm" variant="ghost" className="h-7 gap-1 px-2 text-xs" disabled={busy} onClick={() => setNaming(true)} data-testid="history-rename">
                      <Pencil className="size-3.5" />
                      {meta.name ? t('common.rename') : t('history.name')}
                    </Button>
                    <Button size="sm" variant="ghost" className="h-7 gap-1 px-2 text-xs" disabled={busy} onClick={remove} data-testid="history-delete">
                      <Trash2 className="size-3.5" />
                      {t('common.delete')}
                    </Button>
                    {!readOnly && (
                      <Button size="sm" className="h-7 gap-1 px-2 text-xs" disabled={busy || content === null || content === current} onClick={restore} data-testid="history-restore">
                        <RotateCcw className="size-3.5" />
                        {t('history.restore')}
                      </Button>
                    )}
                  </>
                )}
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-auto" data-testid="history-content">
              {shown === null ? (
                <p className="p-4 text-sm text-muted-foreground">{t('app.loading')}</p>
              ) : view === 'diff' && diff ? (
                <DiffView lines={diff} />
              ) : (
                renderContent ? (
                  renderContent(shown)
                ) : (
                  <div className="px-6 py-4">
                    <MarkdownPreview text={shown} {...preview} />
                  </div>
                )
              )}
            </div>
          </div>
        </div>
        <PromptDialog
          open={naming}
          title={t('history.renameTitle')}
          initial={meta?.name ?? ''}
          placeholder={t('history.namePlaceholder')}
          onClose={() => setNaming(false)}
          onSubmit={rename}
        />
      </DialogContent>
    </Dialog>
  )
}
