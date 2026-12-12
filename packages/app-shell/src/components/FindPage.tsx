// 「尋找與問答」頁：打關鍵字或一句話，下面列出符合的頁面和資料列（跟尋找視窗同一個搜尋）；
// 按 Enter 讓 AI 在工作區裡找、讀過之後回答，回答裡的 [[連結]] 點了打開那一頁。問答的邏輯在 ai/ask.ts。
import { MarkdownPreview } from '@share-doc/editor'
import { useT } from '@share-doc/i18n'
import { Button } from '@share-doc/ui-kit/components/button'
import { Check, Copy, FileText, Loader2, MessageCircleQuestionMark, Search, Sparkles, Square, TriangleAlert } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ask, stopAsk, useAsk, type AskStep } from '../ai/ask'
import { useGenerativeReady } from '../ai/hooks'
import { runCommand } from '../commands'
import { useFind } from '../find'
import { useHost } from '../host-context'
import { openWikiLink } from '../links'
import { useNav } from '../stores'
import { useWorkspace } from '../workspace-context'
import { HitRow, useOpenHit, useSearchHits } from './SearchHits'

/** 這一頁最多列幾筆。 */
const LIMIT = 30

function Step({ step }: { step: AskStep }) {
  const t = useT()
  const Icon = step.status === 'running' ? Loader2 : step.status === 'error' ? TriangleAlert : step.kind === 'search' ? Search : FileText
  const key = step.kind === 'search' ? (step.status === 'running' ? 'searching' : step.status === 'error' ? 'searchFailed' : 'searched') : step.status === 'running' ? 'reading' : step.status === 'error' ? 'readFailed' : 'read'
  return (
    <div className="flex items-center gap-1.5 text-xs text-muted-foreground" data-testid="find-step" data-kind={step.kind} data-status={step.status}>
      <Icon className={`size-3.5 shrink-0 ${step.status === 'running' ? 'animate-spin' : ''}`} />
      <span className="truncate">{t(`find.${key}`, { label: step.label, count: step.count ?? 0 })}</span>
    </div>
  )
}

function Answer() {
  const t = useT()
  const { registry } = useHost()
  const { doc, tree } = useWorkspace()
  const open = useNav((s) => s.open)
  const openRow = useNav((s) => s.openRow)
  const a = useAsk()
  const [copied, setCopied] = useState(false)
  // 回答裡的連結：[[頁面]] 打開那一頁（模型寫了不存在的標題時不建立新筆記，只提示），網址在瀏覽器打開
  const onOpenLink = useCallback(
    (target: string, kind: 'url' | 'wikilink') => {
      if (kind === 'url') {
        if (/^https?:\/\//.test(target)) window.open(target, '_blank', 'noopener')
        return
      }
      void openWikiLink(target, { registry, workspace: doc, tree, open, openRow, onCreated: () => {}, readOnly: true, onMissing: (title) => toast.error(t('find.missingLink', { title })) })
    },
    [registry, doc, tree, open, openRow, t],
  )
  const running = a.status === 'running'
  return (
    <section className="rounded-lg border bg-card p-4" data-testid="find-answer" data-status={a.status}>
      <div className="mb-2 flex items-start gap-2">
        <Sparkles className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <h2 className="min-w-0 flex-1 text-sm font-medium [overflow-wrap:anywhere]" data-testid="find-question">{a.question}</h2>
      </div>
      {!!a.steps.length && (
        <div className="mb-2 flex flex-col gap-1" data-testid="find-steps">
          {a.steps.map((s) => (
            <Step key={s.id} step={s} />
          ))}
        </div>
      )}
      {a.answer ? (
        <MarkdownPreview embedded text={a.answer} className="sd-ai-answer" onOpenLink={onOpenLink} />
      ) : (
        running && !a.steps.some((s) => s.status === 'running') && <div className="text-sm text-muted-foreground" data-testid="find-thinking">{t('ai.chat.thinking')}</div>
      )}
      {running && a.answer && <span className="inline-block h-3.5 w-1.5 animate-pulse rounded-sm bg-foreground/50 align-middle" aria-hidden />}
      {a.status === 'stopped' && <div className="mt-1 text-xs text-muted-foreground">{t('ai.chat.stopped')}</div>}
      {a.stop === 'length' && <div className="mt-1 text-xs text-amber-600 dark:text-amber-400">{t('ai.chat.cutOff')}</div>}
      {a.stop === 'refusal' && <div className="mt-1 text-xs text-amber-600 dark:text-amber-400">{t('ai.chat.refused')}</div>}
      {a.status === 'error' && (
        <div role="alert" className="mt-1 rounded-md bg-destructive/10 px-2 py-1.5 text-xs text-destructive [overflow-wrap:anywhere]" data-testid="find-error">
          {a.error}
        </div>
      )}
      {!running && a.answer && (
        <div className="mt-2 flex gap-1">
          <Button
            variant="ghost"
            size="sm"
            className="h-6 gap-1 px-1.5 text-xs text-muted-foreground"
            data-testid="find-copy"
            onClick={() =>
              void navigator.clipboard.writeText(a.answer).then(() => {
                setCopied(true)
                setTimeout(() => setCopied(false), 1500)
              })
            }
          >
            {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
            {t('ai.chat.copy')}
          </Button>
        </div>
      )}
    </section>
  )
}

export function FindPage() {
  const t = useT()
  const { host, registry } = useHost()
  const { doc, tree, info } = useWorkspace()
  const query = useFind((s) => s.query)
  const setQuery = useFind((s) => s.setQuery)
  const focus = useFind((s) => s.focus)
  const { hits, settled } = useSearchHits(query, true, LIMIT)
  const openHit = useOpenHit()
  const { state, conn } = useGenerativeReady()
  const asked = useAsk((s) => s.workspace === info.id && s.status !== 'idle')
  const running = useAsk((s) => s.workspace === info.id && s.status === 'running')
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    input.current?.focus()
    input.current?.select()
  }, [focus])

  const q = query.trim()
  const submit = () => {
    if (!q) return
    if (state === 'ready') void ask(q, { deps: { host, registry, workspace: doc, tree }, target: conn, workspace: info.id })
    // 沒有設定 AI：Enter 打開第一筆（跟尋找視窗一樣）
    else if (settled === q && hits[0]) openHit(hits[0])
  }

  return (
    <div className="h-full overflow-auto" data-region="find" data-testid="find-page">
      <div className="mx-auto flex max-w-[820px] flex-col gap-5 px-8 py-8 max-md:px-4 max-md:py-5">
        <div className="flex items-center gap-3">
          <MessageCircleQuestionMark className="size-6 text-muted-foreground" />
          <h1 className="flex-1 text-2xl font-semibold">{t('find.title')}</h1>
        </div>
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2 rounded-lg border bg-background px-3 focus-within:ring-2 focus-within:ring-ring/40">
            <Search className="size-4 shrink-0 text-muted-foreground" />
            <input
              ref={input}
              autoFocus
              className="h-11 min-w-0 flex-1 bg-transparent text-sm outline-none"
              placeholder={t('find.placeholder')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.key !== 'Enter') return
                e.preventDefault()
                submit()
              }}
              data-testid="find-input"
            />
            {running ? (
              <Button size="sm" variant="outline" className="h-7 gap-1" onClick={stopAsk} data-testid="find-stop">
                <Square className="size-3" />
                {t('find.stop')}
              </Button>
            ) : (
              state === 'ready' && (
                <Button size="sm" className="h-7 gap-1" disabled={!q} onClick={submit} data-testid="find-ask">
                  <Sparkles className="size-3.5" />
                  {t('find.ask')}
                </Button>
              )
            )}
          </div>
          {state === 'setup' && (
            <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground" data-testid="find-setup">
              {t('find.setup')}
              <button className="underline hover:text-foreground" onClick={() => runCommand('aiSettings')} data-testid="find-open-settings">
                {t('find.openSettings')}
              </button>
            </p>
          )}
        </div>

        {asked && <Answer />}

        {!q ? (
          !asked && <p className="text-sm text-muted-foreground" data-testid="find-hint">{t(state === 'ready' ? 'find.hintAsk' : 'find.hint')}</p>
        ) : (
          <section data-testid="find-results">
            <h2 className="mb-1 px-1 text-xs font-medium text-muted-foreground">{t('find.results')}</h2>
            {hits.length === 0 ? (
              settled === q && <p className="px-1 py-2 text-sm text-muted-foreground">{t('search.empty')}</p>
            ) : (
              <div role="listbox" className="-mx-2">
                {hits.map((h) => (
                  <HitRow key={h.id} hit={h} active={false} onOpen={() => openHit(h)} />
                ))}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  )
}
