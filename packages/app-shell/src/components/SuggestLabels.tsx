// 「根據筆記建議標籤」：取一部分筆記給生成模型看，列出建議（名稱＋說明＋舉例的筆記），使用者勾選、修改之後才建立。
// 送出前講明會送什麼、送到哪裡；不會自動建立任何標籤。邏輯在 ../ai/suggest-labels.ts，規格見 docs/settings-and-ai-spec.md §3.8。
import { useT } from '@share-doc/i18n'
import { addLabel, readLabels, setClassifySettings } from '@share-doc/model'
import { Button } from '@share-doc/ui-kit/components/button'
import { Checkbox } from '@share-doc/ui-kit/components/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@share-doc/ui-kit/components/dialog'
import { Input } from '@share-doc/ui-kit/components/input'
import { Loader2, Sparkles } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useClassifyBatchRequest, useDecisionReady, useGenerativeReady } from '../ai/hooks'
import { sampleChars, sampleNotes, SAMPLE_CHARS, suggestLabels, type LabelSuggestion, type NoteSample } from '../ai/suggest-labels'
import { useAiSettings } from '../ai/settings'
import { useHost } from '../host-context'
import { useClassifySettings } from '../labels'
import { openSettings } from '../settings-nav'
import { useWorkspace } from '../workspace-context'

/** 至少要有幾篇夠長的筆記才值得問（太少看不出類別）。 */
const MIN_SAMPLES = 3

type Item = LabelSuggestion & { checked: boolean }

type Step =
  | { k: 'sampling' }
  /** 這台裝置還沒設定生成模型。 */
  | { k: 'setup' }
  /** 夠長的筆記太少。 */
  | { k: 'few'; count: number }
  | { k: 'confirm'; samples: NoteSample[] }
  | { k: 'loading'; samples: NoteSample[] }
  | { k: 'error'; samples: NoteSample[]; message: string }
  | { k: 'review'; samples: NoteSample[]; items: Item[] }
  | { k: 'done'; count: number }

export function SuggestLabels({ prominent }: { prominent: boolean }) {
  const t = useT()
  const { host, registry } = useHost()
  const { doc } = useWorkspace()
  const { state: generative, conn } = useGenerativeReady()
  const decisionReady = useDecisionReady()
  const requestBatch = useClassifyBatchRequest((s) => s.request)
  const classify = useClassifySettings(doc)
  const decisionUrl = useAiSettings((s) => s.decision.baseUrl)
  const [step, setStep] = useState<Step | null>(null)
  // 建立完的那一步：順便開啟自動分類（還沒開、這台裝置有決策模型時才問；預設不勾，講明內容會送到哪裡）
  const [alsoAuto, setAlsoAuto] = useState(false)
  const offerAuto = !!decisionReady && !classify.enabled
  const finish = () => {
    if (offerAuto && alsoAuto) setClassifySettings(doc, { enabled: true })
    close()
  }
  // 進行中的取樣或請求：關掉對話框之後回來的結果不要了
  const job = useRef<{ cancelled: boolean } | null>(null)
  const cancel = () => {
    if (job.current) job.current.cancelled = true
    job.current = null
  }
  useEffect(() => cancel, [])
  const close = () => {
    cancel()
    setStep(null)
  }

  const start = async () => {
    if (generative !== 'ready') return setStep({ k: 'setup' })
    const signal = (job.current = { cancelled: false })
    setStep({ k: 'sampling' })
    try {
      const samples = await sampleNotes(registry, doc, { signal })
      if (signal.cancelled) return
      setStep(samples.length < MIN_SAMPLES ? { k: 'few', count: samples.length } : { k: 'confirm', samples })
    } catch (e) {
      if (!signal.cancelled) setStep({ k: 'error', samples: [], message: e instanceof Error ? e.message : String(e) })
    }
  }

  const ask = async (samples: NoteSample[]) => {
    const signal = (job.current = { cancelled: false })
    setStep({ k: 'loading', samples })
    try {
      const found = await suggestLabels(host, conn, samples, readLabels(doc))
      if (signal.cancelled) return
      setStep({ k: 'review', samples, items: found.map((s) => ({ ...s, checked: true })) })
    } catch (e) {
      if (!signal.cancelled) setStep({ k: 'error', samples, message: e instanceof Error ? e.message : String(e) })
    }
  }

  const create = (items: Item[]) => {
    const before = readLabels(doc).length
    doc.transact(() => {
      for (const it of items) if (it.checked && it.name.trim()) addLabel(doc, { name: it.name, description: it.description })
    })
    setStep({ k: 'done', count: readLabels(doc).length - before })
  }

  const patch = (items: Item[], i: number, p: Partial<Item>) => items.map((it, j) => (j === i ? { ...it, ...p } : it))
  const chosen = step?.k === 'review' ? step.items.filter((it) => it.checked && it.name.trim()).length : 0

  return (
    <>
      <div className="flex flex-col gap-1">
        <Button size="sm" variant={prominent ? 'default' : 'outline'} className="self-start" onClick={() => void start()} data-testid="labels-suggest">
          <Sparkles />
          {t('labels.suggest.button')}
        </Button>
        <p className="text-xs text-muted-foreground">{t('labels.suggest.buttonHint')}</p>
      </div>
      <Dialog open={!!step} onOpenChange={(o) => !o && close()}>
        <DialogContent className="sm:max-w-lg" data-testid="labels-suggest-dialog" data-step={step?.k}>
          <DialogHeader>
            <DialogTitle>{t('labels.suggest.title')}</DialogTitle>
            <DialogDescription data-testid="labels-suggest-message">
              {step?.k === 'sampling' && t('labels.suggest.sampling')}
              {step?.k === 'setup' && t('labels.suggest.setup')}
              {step?.k === 'few' && t('labels.suggest.few', { count: step.count, min: MIN_SAMPLES })}
              {step?.k === 'confirm' &&
                t('labels.suggest.confirm', { count: step.samples.length, chars: SAMPLE_CHARS, total: sampleChars(step.samples).toLocaleString(), url: conn.baseUrl, model: conn.model })}
              {step?.k === 'loading' && t('labels.suggest.loading', { count: step.samples.length })}
              {step?.k === 'error' && t('labels.suggest.failed', { message: step.message })}
              {step?.k === 'review' && (step.items.length ? t('labels.suggest.review') : t('labels.suggest.none'))}
              {step?.k === 'done' && t('labels.suggest.done', { count: step.count })}
            </DialogDescription>
          </DialogHeader>

          {(step?.k === 'sampling' || step?.k === 'loading') && <Loader2 className="mx-auto size-5 animate-spin text-muted-foreground" />}

          {step?.k === 'review' && step.items.length > 0 && (
            <ul className="flex max-h-[50vh] flex-col divide-y overflow-y-auto rounded-md border" data-testid="labels-suggest-list">
              {step.items.map((it, i) => (
                <li key={i} className="flex gap-2 px-3 py-2" data-testid="labels-suggest-item">
                  <Checkbox
                    className="mt-1.5"
                    checked={it.checked}
                    aria-label={t('labels.suggest.include', { name: it.name })}
                    onCheckedChange={(v) => setStep({ ...step, items: patch(step.items, i, { checked: v === true }) })}
                    data-testid="labels-suggest-check"
                  />
                  <div className={`flex min-w-0 flex-1 flex-col gap-1.5 ${it.checked ? '' : 'opacity-50'}`}>
                    <Input
                      className="h-7"
                      value={it.name}
                      aria-label={t('labels.name')}
                      onChange={(e) => setStep({ ...step, items: patch(step.items, i, { name: e.target.value }) })}
                      data-testid="labels-suggest-name"
                    />
                    <Input
                      className="h-7 text-xs"
                      value={it.description}
                      aria-label={t('labels.description')}
                      placeholder={t('labels.descriptionPlaceholder')}
                      onChange={(e) => setStep({ ...step, items: patch(step.items, i, { description: e.target.value }) })}
                      data-testid="labels-suggest-description"
                    />
                    {it.examples.length > 0 && (
                      <p className="truncate text-xs text-muted-foreground" data-testid="labels-suggest-examples">
                        {t('labels.suggest.examples', { titles: it.examples.map((x) => x || t('labels.suggest.untitled')).join('、') })}
                      </p>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}

          {step?.k === 'done' && (
            <p className="text-xs text-muted-foreground" data-testid="labels-suggest-next">
              {decisionReady ? t('labels.suggest.nextReady') : t('labels.suggest.nextNoKey')}
            </p>
          )}
          {step?.k === 'done' && offerAuto && (
            <label className="flex items-start gap-2 text-sm">
              <Checkbox className="mt-0.5" checked={alsoAuto} onCheckedChange={(v) => setAlsoAuto(v === true)} data-testid="labels-suggest-auto" />
              <span className="flex flex-col gap-0.5">
                {t('labels.suggest.alsoAuto')}
                <span className="text-xs text-muted-foreground">{t('labels.suggest.alsoAutoHint', { url: decisionUrl })}</span>
              </span>
            </label>
          )}

          <DialogFooter>
            {step?.k === 'setup' && (
              <Button
                size="sm"
                onClick={() => {
                  close()
                  openSettings('ai', 'generative')
                }}
                data-testid="labels-suggest-open-ai"
              >
                {t('labels.suggest.openAi')}
              </Button>
            )}
            {step?.k === 'confirm' && (
              <>
                <Button size="sm" variant="outline" onClick={close}>
                  {t('common.cancel')}
                </Button>
                <Button size="sm" onClick={() => void ask(step.samples)} data-testid="labels-suggest-send">
                  {t('labels.suggest.send')}
                </Button>
              </>
            )}
            {(step?.k === 'sampling' || step?.k === 'loading') && (
              <Button size="sm" variant="outline" onClick={close}>
                {t('common.cancel')}
              </Button>
            )}
            {step?.k === 'few' && (
              <Button size="sm" variant="outline" onClick={close}>
                {t('labels.suggest.close')}
              </Button>
            )}
            {step?.k === 'error' && (
              <>
                <Button size="sm" variant="outline" onClick={close}>
                  {t('labels.suggest.close')}
                </Button>
                {step.samples.length > 0 && (
                  <Button size="sm" onClick={() => void ask(step.samples)} data-testid="labels-suggest-retry">
                    {t('labels.suggest.retry')}
                  </Button>
                )}
              </>
            )}
            {step?.k === 'review' && (
              <>
                <Button size="sm" variant="ghost" className="sm:mr-auto" onClick={() => void ask(step.samples)} data-testid="labels-suggest-again">
                  {t('labels.suggest.again')}
                </Button>
                <Button size="sm" variant="outline" onClick={close}>
                  {t('common.cancel')}
                </Button>
                {step.items.length > 0 && (
                  <Button size="sm" disabled={chosen === 0} onClick={() => create(step.items)} data-testid="labels-suggest-create">
                    {t('labels.suggest.create', { count: chosen })}
                  </Button>
                )}
              </>
            )}
            {step?.k === 'done' && (
              <>
                <Button size="sm" variant="outline" onClick={finish} data-testid="labels-suggest-finish">
                  {t('labels.suggest.finish')}
                </Button>
                {decisionReady ? (
                  <Button
                    size="sm"
                    onClick={() => {
                      finish()
                      requestBatch()
                    }}
                    data-testid="labels-suggest-classify"
                  >
                    {t('labels.suggest.classifyNow')}
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    onClick={() => {
                      close()
                      openSettings('ai', 'decision')
                    }}
                    data-testid="labels-suggest-open-decision"
                  >
                    {t('classify.openAi')}
                  </Button>
                )}
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
