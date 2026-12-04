// 筆記標題下方的標籤列：貼著的標籤（自動分類貼的有記號）、自動分類的建議（虛線，點一下接受或關掉）、「+ 標籤」選單。
// 放在 NotePage 的標題下面（四種模式共用），規格見 docs/settings-and-ai-spec.md §3.1。
import { optionClass } from '@share-doc/database-view'
import { useT } from '@share-doc/i18n'
import { acceptSuggestion, addLabel, addNodeLabel, dismissSuggestion, removeNodeLabel, type Label } from '@share-doc/model'
import { Button } from '@share-doc/ui-kit/components/button'
import { Input } from '@share-doc/ui-kit/components/input'
import { Popover, PopoverContent, PopoverTrigger } from '@share-doc/ui-kit/components/popover'
import { Check, Loader2, Plus, Settings2, Sparkles, Wand2, X } from 'lucide-react'
import { toast } from 'sonner'
import { classifyNote } from '../ai/classify'
import { useDecisionReady } from '../ai/hooks'
import { useAiSettings } from '../ai/settings'
import { useHost } from '../host-context'
import { useState } from 'react'
import { showLabel } from '../label-filter'
import { useLabels, useNodeLabels } from '../labels'
import { openSettings } from '../settings-nav'
import { useWorkspace } from '../workspace-context'
import { useReadOnly } from './SyncPanel'

export function NoteLabels({ nodeId }: { nodeId: string }) {
  const t = useT()
  const { doc } = useWorkspace()
  const readOnly = useReadOnly()
  const labels = useLabels(doc)
  const mine = useNodeLabels(doc, nodeId)
  const byId = new Map(labels.map((l) => [l.id, l]))
  const attached = labels.filter((l) => mine.labels.has(l.id))
  const suggested = labels.filter((l) => mine.suggested.has(l.id))
  if (readOnly && !attached.length) return null
  return (
    <div className="flex flex-wrap items-center gap-1.5 pt-2" data-testid="note-labels">
      {attached.map((l) => (
        <span key={l.id} className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs ${optionClass(l.color)}`} data-testid="note-label" data-label={l.name}>
          {mine.labels.get(l.id) === 'auto' && <Sparkles className="size-3 opacity-70" aria-label={t('labels.autoApplied')} data-testid="note-label-auto" />}
          <button type="button" className="rounded hover:underline" title={t('labels.filter.show', { name: l.name })} onClick={() => showLabel(l.id)} data-testid="note-label-show">
            {l.name}
          </button>
          {!readOnly && (
            <button
              type="button"
              className="rounded opacity-60 hover:opacity-100"
              aria-label={t('labels.remove', { name: l.name })}
              onClick={() => removeNodeLabel(doc, nodeId, l.id)}
              data-testid="note-label-remove"
            >
              <X className="size-3" />
            </button>
          )}
        </span>
      ))}
      {!readOnly &&
        suggested.map((l) => (
          <span
            key={l.id}
            className="inline-flex items-center gap-1 rounded border border-dashed px-1.5 py-0.5 text-xs text-muted-foreground"
            title={t('labels.suggestedHint', { confidence: Math.round((mine.suggested.get(l.id) ?? 0) * 100) })}
            data-testid="note-label-suggested"
            data-label={l.name}
          >
            <Sparkles className="size-3" />
            {byId.get(l.id)?.name}
            <button type="button" className="rounded hover:text-foreground" aria-label={t('labels.accept')} onClick={() => acceptSuggestion(doc, nodeId, l.id)} data-testid="note-label-accept">
              <Check className="size-3" />
            </button>
            <button type="button" className="rounded hover:text-foreground" aria-label={t('labels.dismiss')} onClick={() => dismissSuggestion(doc, nodeId, l.id)} data-testid="note-label-dismiss">
              <X className="size-3" />
            </button>
          </span>
        ))}
      {!readOnly && <AddLabel nodeId={nodeId} labels={labels} attached={mine.labels} />}
    </div>
  )
}

function AddLabel({ nodeId, labels, attached }: { nodeId: string; labels: Label[]; attached: ReadonlyMap<string, unknown> }) {
  const t = useT()
  const { doc } = useWorkspace()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const q = query.trim().toLocaleLowerCase()
  const shown = labels.filter((l) => !q || l.name.toLocaleLowerCase().includes(q))
  const exact = labels.some((l) => l.name.trim().toLocaleLowerCase() === q)
  const toggle = (l: Label) => (attached.has(l.id) ? removeNodeLabel(doc, nodeId, l.id) : addNodeLabel(doc, nodeId, l.id))
  const create = () => {
    if (!query.trim()) return
    addNodeLabel(doc, nodeId, addLabel(doc, { name: query }))
    setQuery('')
  }
  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        setOpen(o)
        if (!o) setQuery('')
      }}
    >
      <PopoverTrigger asChild>
        <Button variant="ghost" size="xs" className="h-6 text-muted-foreground" data-testid="note-label-add">
          <Plus />
          {t('labels.add')}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 gap-1.5 p-1.5" data-testid="note-label-menu">
        <Input
          className="h-7"
          value={query}
          autoFocus
          placeholder={t('labels.searchOrCreate')}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
            e.preventDefault()
            const hit = labels.find((l) => l.name.trim().toLocaleLowerCase() === q)
            if (hit) toggle(hit)
            else create()
          }}
          data-testid="note-label-query"
        />
        <ul className="flex max-h-56 flex-col overflow-auto">
          {shown.map((l) => (
            <li key={l.id}>
              <button
                type="button"
                className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-sm hover:bg-accent"
                onClick={() => toggle(l)}
                data-testid="note-label-option"
                data-label={l.name}
              >
                <Check className={`size-3.5 ${attached.has(l.id) ? '' : 'invisible'}`} />
                <span className={`truncate rounded px-1.5 text-xs ${optionClass(l.color)}`}>{l.name}</span>
              </button>
            </li>
          ))}
          {q && !exact && (
            <li>
              <button type="button" className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-sm hover:bg-accent" onClick={create} data-testid="note-label-create">
                <Plus className="size-3.5" />
                {t('labels.create', { name: query.trim() })}
              </button>
            </li>
          )}
        </ul>
        <ClassifyNow nodeId={nodeId} onDone={() => setOpen(false)} />
        <button
          type="button"
          className="flex items-center gap-2 border-t px-2 pt-1.5 pb-0.5 text-left text-xs text-muted-foreground hover:text-foreground"
          onClick={() => {
            setOpen(false)
            openSettings('workspace', 'labels')
          }}
          data-testid="note-label-manage"
        >
          <Settings2 className="size-3.5" />
          {t('labels.manage')}
        </button>
      </PopoverContent>
    </Popover>
  )
}

/** 「立即分類」：這台裝置有決策模型的 key、有參加自動分類的標籤時才出現（不管自動分類開了沒）。 */
function ClassifyNow({ nodeId, onDone }: { nodeId: string; onDone: () => void }) {
  const t = useT()
  const { host, registry } = useHost()
  const { doc } = useWorkspace()
  const has = useDecisionReady()
  const decision = useAiSettings((s) => s.decision)
  const labels = useLabels(doc)
  const [busy, setBusy] = useState(false)
  if (!has || !labels.some((l) => l.auto)) return null
  return (
    <button
      type="button"
      disabled={busy}
      className="flex items-center gap-2 border-t px-2 pt-1.5 pb-0.5 text-left text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
      onClick={() => {
        setBusy(true)
        void (async () => {
          const note = await registry.acquire(nodeId)
          try {
            const r = await classifyNote(host, doc, nodeId, note, decision, { force: true })
            const pct = Math.round((r.confidence ?? 0) * 100)
            if (r.outcome === 'too-short') toast.info(t('classify.tooShort'))
            else if (r.outcome === 'applied') toast.success(t('classify.applied', { name: r.label ?? '', confidence: pct }))
            else if (r.outcome === 'suggested') toast.info(t('classify.suggested', { name: r.label ?? '', confidence: pct }))
            else if (r.outcome === 'busy') toast.info(t('classify.busy'))
            else toast.info(t('classify.noMatch'))
            onDone()
          } catch (e) {
            toast.error(t('classify.failed', { message: e instanceof Error ? e.message : String(e) }))
          } finally {
            registry.release(nodeId)
            setBusy(false)
          }
        })()
      }}
      data-testid="note-label-classify"
    >
      {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Wand2 className="size-3.5" />}
      {t('classify.now')}
    </button>
  )
}
