// 設定「工作區 › 分類」上半部：自動分類的開關、自動套用門檻、批次分類（先估算費用）。
// 開關和門檻存在工作區文件（所有成員共用）；實際送出的是有決策模型 key 的裝置。規格見 docs/settings-and-ai-spec.md §3.4。
import { useT } from '@share-doc/i18n'
import { setClassifySettings } from '@share-doc/model'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@share-doc/ui-kit/components/alert-dialog'
import { Button } from '@share-doc/ui-kit/components/button'
import { Checkbox } from '@share-doc/ui-kit/components/checkbox'
import { Loader2, Wand2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { estimateTokens, estimateUsd, planBatch, runBatch, type BatchPlan, type BatchResult } from '../ai/classify'
import { useClassifyBatchRequest, useDecisionReady } from '../ai/hooks'
import { useAiSettings } from '../ai/settings'
import { useHost } from '../host-context'
import { useClassifySettings, useLabels } from '../labels'
import { openSettings } from '../settings-nav'
import { useWorkspace } from '../workspace-context'
import { useReadOnly } from './SyncPanel'

const fmtUsd = (usd: number) => (usd < 0.01 ? '< $0.01' : `$${usd.toFixed(2)}`)

export function ClassifySettings() {
  const t = useT()
  const { host, registry } = useHost()
  const { doc } = useWorkspace()
  const readOnly = useReadOnly()
  const settings = useClassifySettings(doc)
  const labels = useLabels(doc)
  const decision = useAiSettings((s) => s.decision)
  const has = useDecisionReady()
  const [consent, setConsent] = useState(false)
  const [plan, setPlan] = useState<(BatchPlan & { force: boolean }) | null>(null)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [planning, setPlanning] = useState<{ checked: number; total: number } | null>(null)
  // 上一次批次的結果留在畫面上（提示一下就消失，看不出貼了幾篇、幾篇沒有適合的）
  const [result, setResult] = useState<BatchResult | null>(null)
  // 進行中的估算或分類：按「停止」、關掉設定都會停下來
  const job = useRef<{ cancelled: boolean } | null>(null)
  useEffect(
    () => () => {
      if (job.current) job.current.cancelled = true
    },
    [],
  )
  const autoCount = labels.filter((l) => l.auto).length
  const missingDescriptions = labels.filter((l) => l.auto && !l.description.trim()).length

  const prepare = async (force: boolean) => {
    const signal = (job.current = { cancelled: false })
    setPlanning({ checked: 0, total: 0 })
    try {
      const p = await planBatch(registry, doc, decision, force, { signal, onProgress: (checked, total) => !signal.cancelled && setPlanning({ checked, total }) })
      if (!signal.cancelled) setPlan({ ...p, force })
    } finally {
      if (!signal.cancelled) setPlanning(null)
      if (job.current === signal) job.current = null
    }
  }
  const run = async (p: BatchPlan & { force: boolean }) => {
    const signal = (job.current = { cancelled: false })
    setProgress({ done: 0, total: p.ids.length })
    setResult(null)
    const r = await runBatch(host, registry, doc, p.ids, decision, {
      force: p.force,
      signal,
      onProgress: (done, failed) => !signal.cancelled && setProgress({ done: done + failed, total: p.ids.length }),
    })
    if (job.current === signal) job.current = null
    if (signal.cancelled) return
    setProgress(null)
    setResult(r)
    if (r.failed) toast.error(t('classify.batchFailed', { done: r.done, failed: r.failed, message: r.errors[0] ?? '' }))
    else toast.success(t('classify.batchDone', { count: r.done }))
  }

  // 建議的標籤建立完之後按「分類現有的筆記」：跟按下面的按鈕一樣，先估算再確認
  const requested = useClassifyBatchRequest((s) => s.n)
  const handled = useRef(requested)
  useEffect(() => {
    if (requested === handled.current) return
    handled.current = requested
    if (has && !readOnly && !job.current) void prepare(false)
  }, [requested])

  return (
    <section className="flex flex-col gap-3 rounded-md border p-3" data-testid="classify-settings">
      <h3 className="text-xs font-medium text-muted-foreground">{t('classify.title')}</h3>
      {has === false && (
        <p className="text-xs text-muted-foreground" data-testid="classify-no-key">
          {t('classify.noKey')}{' '}
          <button type="button" className="underline hover:text-foreground" onClick={() => openSettings('ai', 'decision')} data-testid="classify-open-ai">
            {t('classify.openAi')}
          </button>
        </p>
      )}
      <label className="flex items-center gap-2 text-sm">
        <Checkbox
          checked={settings.enabled}
          disabled={readOnly}
          onCheckedChange={(v) => {
            if (v === true) setConsent(true)
            else setClassifySettings(doc, { enabled: false })
          }}
          data-testid="classify-enabled"
        />
        {t('classify.enable')}
      </label>
      <p className="text-xs text-muted-foreground">{t('classify.enableHint')}</p>
      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between text-sm">
          <span>{t('classify.threshold')}</span>
          <span className="font-mono text-xs" data-testid="classify-threshold-value">
            {Math.round(settings.threshold * 100)}%
          </span>
        </div>
        <input
          type="range"
          min={0.5}
          max={0.99}
          step={0.01}
          disabled={readOnly}
          value={settings.threshold}
          onChange={(e) => setClassifySettings(doc, { threshold: Number(e.target.value) })}
          aria-label={t('classify.threshold')}
          data-testid="classify-threshold"
        />
        <p className="text-xs text-muted-foreground">{t('classify.thresholdHint')}</p>
      </div>
      {autoCount > 0 && missingDescriptions > 0 && <p className="text-xs text-amber-700 dark:text-amber-400">{t('classify.missingDescriptions', { count: missingDescriptions })}</p>}
      {has && !readOnly && autoCount > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" disabled={!!planning || !!progress} onClick={() => void prepare(false)} data-testid="classify-batch">
            {planning ? <Loader2 className="animate-spin" /> : <Wand2 />}
            {t('classify.batch')}
          </Button>
          <Button size="sm" variant="ghost" disabled={!!planning || !!progress} onClick={() => void prepare(true)} data-testid="classify-batch-all">
            {t('classify.batchAll')}
          </Button>
          {planning && planning.total > 0 && <span className="text-xs text-muted-foreground">{t('classify.checking', planning)}</span>}
          {progress && (
            <span className="text-xs text-muted-foreground" data-testid="classify-progress">
              {t('classify.progress', progress)}
            </span>
          )}
          {(planning || progress) && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                if (job.current) job.current.cancelled = true
                job.current = null
                setPlanning(null)
                setProgress(null)
              }}
              data-testid="classify-cancel"
            >
              {t('classify.cancel')}
            </Button>
          )}
        </div>
      )}

      {result && (
        <p className="rounded-md bg-muted px-2 py-1.5 text-xs" data-testid="classify-result">
          {t('classify.result', { applied: result.applied, suggested: result.suggested, none: result.none })}
          {result.failed > 0 && ` ${t('classify.resultFailed', { failed: result.failed })}`}
        </p>
      )}

      <AlertDialog open={consent} onOpenChange={(o) => !o && setConsent(false)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('classify.consentTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t('classify.consent', { url: decision.baseUrl })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction onClick={() => setClassifySettings(doc, { enabled: true })} data-testid="classify-consent">
              {t('classify.enable')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!plan} onOpenChange={(o) => !o && setPlan(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{plan?.force ? t('classify.batchAll') : t('classify.batch')}</AlertDialogTitle>
            <AlertDialogDescription data-testid="classify-estimate">
              {plan && plan.ids.length === 0
                ? t('classify.nothingToDo')
                : plan &&
                  t('classify.estimate', {
                    count: plan.ids.length,
                    tokens: estimateTokens(plan.chars).toLocaleString(),
                    cost: fmtUsd(estimateUsd(plan.chars, decision.provider)),
                    url: decision.baseUrl,
                  })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            {plan && plan.ids.length > 0 && (
              <AlertDialogAction
                onClick={() => {
                  const p = plan
                  setPlan(null)
                  void run(p)
                }}
                data-testid="classify-batch-start"
              >
                {t('classify.start')}
              </AlertDialogAction>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
