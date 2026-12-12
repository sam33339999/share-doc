// 「複習」頁：今天該複習幾張、連續天數、保留率、接下來的量、遺忘曲線，按「開始複習」就在這一頁翻卡片、評分。
// 卡片是筆記裡的 `問題 :: 答案`、`{{挖空}}` 和書的摘錄；排程是 FSRS。設計見 docs/architecture.md 4.9。
import { MarkdownPreview } from '@share-doc/editor'
import { useT } from '@share-doc/i18n'
import {
  clozeParts, dayOf, GRADES, isDue, previewIntervals, reviewQueue, summarize, TARGET_RETENTION,
  type CardKind, type CardStage, type CardState, type Grade, type ReviewSummary,
} from '@share-doc/model'
import { Button } from '@share-doc/ui-kit/components/button'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { ArrowLeft, BookOpen, Brain, CircleCheck, CircleHelp, Flame, GraduationCap, Layers, Target } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { openBookLink } from '../book-notes'
import { useHost } from '../host-context'
import { decksOf, useReviewCards, useReviewProgress, type ReviewCard } from '../review'
import { isTyping } from '../shortcuts'
import { useNav } from '../stores'
import { useToday } from '../tasks'

type T = ReturnType<typeof useT>

/** 間隔：不到一個月用天，不到一年用月，再來用年。 */
function intervalText(t: T, days: number): string {
  if (days < 30) return t('review.interval.days', { count: days })
  if (days < 365) return t('review.interval.months', { count: Math.round((days / 30) * 10) / 10 })
  return t('review.interval.years', { count: Math.round((days / 365) * 10) / 10 })
}

const percent = (n: number) => `${Math.round(n * 100)}%`
/** `2026-12-09` → `12/9`。 */
const shortDay = (day: string) => `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`

// ── 統計 ──

function Tile({ icon, label, value, note, testId }: { icon: ReactNode; label: string; value: string; note?: string; testId: string }) {
  return (
    <div className="flex flex-col gap-1 rounded-lg border bg-card p-4" data-testid={testId}>
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground [&_svg]:size-3.5">
        {icon}
        {label}
      </div>
      <div className="text-2xl font-semibold" data-testid={`${testId}-value`}>{value}</div>
      {note && <div className="text-xs text-muted-foreground">{note}</div>}
    </div>
  )
}

function Panel({ title, note, children, testId, className }: { title: string; note?: string; children: ReactNode; testId: string; className?: string }) {
  return (
    <section className={cn('flex flex-col gap-3 rounded-lg border bg-card p-4', className)} data-testid={testId}>
      <div>
        <h2 className="text-sm font-medium">{title}</h2>
        {note && <p className="mt-0.5 text-xs text-muted-foreground">{note}</p>}
      </div>
      {children}
    </section>
  )
}

/** 接下來 14 天每天到期幾張：一根一天，今天和最多的那天標數字，其他移上去看。 */
function Forecast({ data }: { data: ReviewSummary['forecast'] }) {
  const t = useT()
  const max = Math.max(1, ...data.map((d) => d.count))
  const peak = data.findIndex((d) => d.count === max)
  return (
    <div className="flex h-36 items-stretch gap-0.5" role="img" aria-label={t('review.forecast.title')} data-testid="review-forecast-bars">
      {data.map((d, i) => (
        <div key={d.day} className="group relative flex min-w-0 flex-1 flex-col items-center" data-testid="review-forecast-day" data-count={d.count}>
          <div className="relative flex w-full flex-1 items-end justify-center border-b border-(--viz-axis)">
            {d.count > 0 && (
              <div className="w-full max-w-6 rounded-t-[4px] bg-(--viz-1)" style={{ height: `${Math.max(3, (d.count / max) * 82)}%` }}>
                {(i === 0 || i === peak) && <div className="-mt-4 text-center text-[11px] leading-4 text-foreground">{d.count}</div>}
              </div>
            )}
          </div>
          <div className="mt-1 h-4 text-[10px] leading-4 whitespace-nowrap text-muted-foreground">{i === 0 ? t('review.today') : i % 2 === 0 ? shortDay(d.day) : ''}</div>
          <div className="pointer-events-none absolute -top-1 left-1/2 z-10 hidden -translate-x-1/2 -translate-y-full rounded border bg-popover px-2 py-1 text-xs whitespace-nowrap text-popover-foreground shadow-sm group-hover:block">
            {i === 0 ? t('review.today') : shortDay(d.day)} · {t('review.cards', { count: d.count })}
          </div>
        </div>
      ))}
    </div>
  )
}

/** 遺忘曲線：從現在起都不複習的話，複習過的卡片平均還想得起來多少。 */
function ForgettingCurve({ data }: { data: ReviewSummary['curve'] }) {
  const t = useT()
  const [hover, setHover] = useState<number | null>(null)
  const W = 360
  const H = 150
  const pad = { l: 34, r: 40, t: 10, b: 22 }
  const last = data.length - 1
  const x = (day: number) => pad.l + (day / last) * (W - pad.l - pad.r)
  const y = (recall: number) => pad.t + (1 - recall) * (H - pad.t - pad.b)
  const line = data.map((p, i) => `${i ? 'L' : 'M'}${x(p.day).toFixed(1)},${y(p.recall).toFixed(1)}`).join(' ')
  const shown = hover === null ? null : data[hover]!
  const end = data[last]!
  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full"
        role="img"
        aria-label={t('review.curve.aria', { now: percent(data[0]!.recall), later: percent(end.recall), days: last })}
        data-testid="review-curve-chart"
        onMouseMove={(e) => {
          const box = e.currentTarget.getBoundingClientRect()
          const day = Math.round((((e.clientX - box.left) / box.width) * W - pad.l) / ((W - pad.l - pad.r) / last))
          setHover(Math.min(last, Math.max(0, day)))
        }}
        onMouseLeave={() => setHover(null)}
      >
        {[0, 0.5, 1].map((v) => (
          <g key={v}>
            <line x1={pad.l} x2={W - pad.r} y1={y(v)} y2={y(v)} stroke={v === 0 ? 'var(--viz-axis)' : 'var(--viz-grid)'} strokeWidth={1} />
            <text x={pad.l - 6} y={y(v) + 3.5} textAnchor="end" className="fill-muted-foreground text-[10px]">{percent(v)}</text>
          </g>
        ))}
        {/* 目標：排程會在掉到這條線的時候安排複習 */}
        <line x1={pad.l} x2={W - pad.r} y1={y(TARGET_RETENTION)} y2={y(TARGET_RETENTION)} stroke="var(--viz-axis)" strokeWidth={1} />
        <text x={W - pad.r + 4} y={y(TARGET_RETENTION) + 3.5} className="fill-muted-foreground text-[10px]">{percent(TARGET_RETENTION)}</text>
        {[0, 10, 20, 30].filter((d) => d <= last).map((d) => (
          <text key={d} x={x(d)} y={H - 6} textAnchor="middle" className="fill-muted-foreground text-[10px]">
            {d === 0 ? t('review.curve.now') : t('review.curve.day', { count: d })}
          </text>
        ))}
        <path d={`${line} L${x(last)},${y(0)} L${x(0)},${y(0)} Z`} fill="var(--viz-1)" opacity={0.1} />
        <path d={line} fill="none" stroke="var(--viz-1)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
        {shown && <line x1={x(shown.day)} x2={x(shown.day)} y1={pad.t} y2={y(0)} stroke="var(--viz-axis)" strokeWidth={1} />}
        <circle cx={x((shown ?? end).day)} cy={y((shown ?? end).recall)} r={4} fill="var(--viz-1)" stroke="var(--card)" strokeWidth={2} />
        {!shown && <text x={x(end.day) + 7} y={y(end.recall) + 3.5} className="fill-foreground text-[11px] font-medium">{percent(end.recall)}</text>}
      </svg>
      {shown && (
        <div
          className="pointer-events-none absolute top-0 z-10 -translate-x-1/2 rounded border bg-popover px-2 py-1 text-xs whitespace-nowrap text-popover-foreground shadow-sm"
          style={{ left: `${(x(shown.day) / W) * 100}%` }}
        >
          {shown.day === 0 ? t('review.curve.now') : t('review.curve.day', { count: shown.day })} · {percent(shown.recall)}
        </div>
      )}
    </div>
  )
}

/** 最近 12 週每天複習幾次：一欄一週，越深越多。 */
function Activity({ data }: { data: ReviewSummary['activity'] }) {
  const t = useT()
  const max = Math.max(1, ...data.map((d) => d.reviews))
  // 第一欄從星期日開始：前面補空格
  const lead = new Date(`${data[0]!.day}T00:00:00`).getDay()
  const cells: (ReviewSummary['activity'][number] | null)[] = [...Array<null>(lead).fill(null), ...data]
  const level = (n: number) => (n === 0 ? 0 : Math.min(4, Math.ceil((n / max) * 4)))
  const FILL = ['var(--muted)', 'color-mix(in srgb, var(--viz-1) 30%, var(--card))', 'color-mix(in srgb, var(--viz-1) 55%, var(--card))', 'color-mix(in srgb, var(--viz-1) 80%, var(--card))', 'var(--viz-1)']
  return (
    <div className="flex flex-col gap-2">
      <div className="grid grid-flow-col grid-rows-7 justify-start gap-0.5" role="img" aria-label={t('review.activity.title')} data-testid="review-activity-grid">
        {cells.map((c, i) =>
          c ? (
            <div
              key={c.day}
              className="size-3.5 rounded-[3px]"
              style={{ background: FILL[level(c.reviews)] }}
              title={`${c.day} · ${t('review.times', { count: c.reviews })}`}
              data-testid="review-activity-day"
              data-reviews={c.reviews}
            />
          ) : (
            <div key={`pad${i}`} className="size-3.5" />
          ),
        )}
      </div>
      <div className="flex items-center gap-1 text-[10px] text-muted-foreground">
        {t('review.activity.less')}
        {FILL.map((f) => (
          <span key={f} className="size-2.5 rounded-[2px]" style={{ background: f }} />
        ))}
        {t('review.activity.more')}
      </div>
    </div>
  )
}

const STAGES: { id: CardStage; color: string }[] = [
  { id: 'new', color: 'var(--viz-1)' },
  { id: 'young', color: 'var(--viz-2)' },
  { id: 'mature', color: 'var(--viz-3)' },
]
const KINDS: CardKind[] = ['qa', 'cloze', 'excerpt']

/** 卡片分成還沒看過、學習中、熟了：一條分段的橫條，下面是圖例和數量。 */
function Stages({ summary }: { summary: ReviewSummary }) {
  const t = useT()
  return (
    <div className="flex flex-col gap-3">
      <div className="flex h-3 gap-0.5 overflow-hidden rounded-[4px]" role="img" aria-label={t('review.stages.title')}>
        {STAGES.filter((s) => summary.stages[s.id] > 0).map((s) => (
          <div key={s.id} style={{ background: s.color, flexGrow: summary.stages[s.id], flexBasis: 0 }} title={`${t(`review.stages.${s.id}`)} · ${summary.stages[s.id]}`} />
        ))}
      </div>
      <ul className="flex flex-col gap-1.5 text-sm">
        {STAGES.map((s) => (
          <li key={s.id} className="flex items-center gap-2" data-testid={`review-stage-${s.id}`}>
            <span className="size-2.5 shrink-0 rounded-[2px]" style={{ background: s.color }} />
            <span className="flex-1">
              {t(`review.stages.${s.id}`)} {s.id !== 'new' && <span className="text-xs text-muted-foreground">{t(`review.stages.${s.id}Hint`)}</span>}
            </span>
            <span className="tabular-nums">{summary.stages[s.id]}</span>
          </li>
        ))}
      </ul>
      <div className="border-t pt-2 text-xs text-muted-foreground" data-testid="review-kinds">
        {KINDS.map((k) => `${t(`review.kind.${k}`)} ${summary.kinds[k]}`).join(' · ')}
      </div>
    </div>
  )
}

// 語系檔裡的 `{{` 是 i18next 的變數，說明文字要顯示 `{{ }}` 本身時用 {{l}}、{{r}} 代入
const BRACES = { l: '{{', r: '}}' }

/** 怎麼做卡片（還沒有卡片時放在最上面）。 */
function HowTo() {
  const t = useT()
  return (
    <section id="review-howto" className="flex flex-col gap-3 rounded-lg border bg-card p-5" data-testid="review-howto">
      <h2 className="text-sm font-medium">{t('review.howto.title')}</h2>
      <ul className="flex flex-col gap-3 text-sm">
        {(['qa', 'cloze', 'excerpt'] as const).map((k) => (
          <li key={k} className="flex flex-col gap-1">
            <span>{t(`review.howto.${k}`, BRACES)}</span>
            {k !== 'excerpt' && <code className="w-fit rounded bg-muted px-2 py-1 text-xs">{t(`review.howto.${k}Example`, BRACES)}</code>}
          </li>
        ))}
      </ul>
      <p className="text-sm">{t('review.howto.ai')}</p>
      <p className="text-xs text-muted-foreground">{t('review.howto.slash')}</p>
    </section>
  )
}

/** 這一頁用了哪些記憶的方法（為什麼這樣排）。 */
function Methods() {
  const t = useT()
  return (
    <details className="rounded-lg border bg-card p-4 text-sm" data-testid="review-methods">
      <summary className="cursor-pointer font-medium">{t('review.methods.title')}</summary>
      <dl className="mt-3 flex flex-col gap-3">
        {(['curve', 'spacing', 'recall', 'fsrs', 'tips'] as const).map((k) => (
          <div key={k}>
            <dt className="font-medium">{t(`review.methods.${k}`)}</dt>
            <dd className="mt-0.5 text-muted-foreground">{t(`review.methods.${k}Text`)}</dd>
          </div>
        ))}
      </dl>
    </details>
  )
}

// ── 複習 ──

interface Item {
  card: ReviewCard
  /** 這一輪答過「忘了」，再出現一次（不再記錄，只是再看一次）。 */
  retry: boolean
}

function CardFace({ card, revealed }: { card: ReviewCard; revealed: boolean }) {
  const t = useT()
  const { host } = useHost()
  const nav = useNav()
  if (card.kind === 'cloze') {
    return (
      <p className="text-lg leading-relaxed whitespace-pre-wrap" data-testid="review-front">
        {clozeParts(card.front).map((p, i) =>
          !p.blank ? (
            <span key={i}>{p.text}</span>
          ) : revealed ? (
            <span key={i} className="sd-cloze font-medium" data-testid="review-cloze-answer">{p.text}</span>
          ) : (
            <span key={i} className="sd-cloze inline-block min-w-12 text-center text-muted-foreground" data-testid="review-cloze-blank">…</span>
          ),
        )}
      </p>
    )
  }
  return (
    <div className="flex flex-col gap-4">
      <div data-testid="review-front">
        <MarkdownPreview embedded text={card.kind === 'excerpt' ? card.front.split('\n').map((l) => `> ${l}`).join('\n') : card.front} className="sd-review-card" />
      </div>
      {revealed && (
        <div className="border-t pt-4" data-testid="review-back">
          {card.kind === 'qa' ? (
            <MarkdownPreview embedded text={card.back} className="sd-review-card" />
          ) : (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <BookOpen className="size-4 shrink-0" />
              {host.platform === 'desktop' && card.href ? (
                <button className="text-left hover:underline" onClick={() => void openBookLink(card.href!, nav)} data-testid="review-source">
                  {card.back}
                </button>
              ) : (
                <span data-testid="review-source">{card.back}</span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

const GRADE_KEY: Record<Grade, 'again' | 'hard' | 'good' | 'easy'> = { 1: 'again', 2: 'hard', 3: 'good', 4: 'easy' }

function Session({ items, states, onGrade, onExit }: { items: Item[]; states: Map<string, CardState>; onGrade: (card: string, g: Grade) => void; onExit: () => void }) {
  const t = useT()
  const nav = useNav()
  const [queue, setQueue] = useState(items)
  const [revealed, setRevealed] = useState(false)
  const [done, setDone] = useState(0)
  const total = items.length
  const item = queue[0]
  // 開始那一刻的狀態：按鈕上的間隔照它算（評分之後狀態會變，但那時已經換下一張）
  const next = useMemo(() => (item && !item.retry ? previewIntervals(states.get(item.card.key) ?? null) : null), [item, states])

  const answer = useCallback(
    (g: Grade) => {
      if (!item || !revealed) return
      if (!item.retry) {
        onGrade(item.card.key, g)
        setDone((n) => n + 1)
      }
      setQueue((q) => (g === 1 ? [...q.slice(1), { card: item.card, retry: true }] : q.slice(1)))
      setRevealed(false)
    },
    [item, revealed, onGrade],
  )

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e.target) || e.ctrlKey || e.metaKey || e.altKey) return
      if (e.key === 'Escape') onExit()
      else if (!item) return
      else if (!revealed && (e.key === ' ' || e.key === 'Enter')) setRevealed(true)
      else if (revealed && item.retry && (e.key === '1' || e.key === '3' || e.key === ' ' || e.key === 'Enter')) answer(e.key === '1' ? 1 : 3)
      else if (revealed && !item.retry && ['1', '2', '3', '4'].includes(e.key)) answer(Number(e.key) as Grade)
      else if (revealed && !item.retry && (e.key === ' ' || e.key === 'Enter')) answer(3)
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [item, revealed, answer, onExit])

  return (
    <div className="mx-auto flex h-full max-w-[720px] flex-col gap-4 px-8 py-8 max-md:px-4 max-md:py-5" data-testid="review-session">
      <div className="flex items-center gap-3">
        <Button variant="ghost" size="sm" onClick={onExit} data-testid="review-exit">
          <ArrowLeft />
          {t('review.session.exit')}
        </Button>
        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done}>
          <div className="h-full rounded-full bg-(--viz-1) transition-[width]" style={{ width: `${total ? (done / total) * 100 : 0}%` }} />
        </div>
        <span className="text-xs text-muted-foreground tabular-nums" data-testid="review-progress">{done} / {total}</span>
      </div>

      {!item ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center" data-testid="review-finished">
          <CircleCheck className="size-10 text-(--viz-3)" />
          <h2 className="text-xl font-semibold">{t('review.session.finished')}</h2>
          <p className="text-sm text-muted-foreground">{t('review.session.finishedNote', { count: done })}</p>
          <Button onClick={onExit} data-testid="review-back-to-dashboard">{t('review.session.back')}</Button>
        </div>
      ) : (
        <>
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto rounded-xl border bg-card p-6" data-testid="review-card" data-kind={item.card.kind} data-retry={item.retry || undefined}>
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="rounded bg-muted px-1.5 py-0.5">{t(`review.kind.${item.card.kind}`)}</span>
              {item.retry && <span>{t('review.session.retry')}</span>}
              <span className="flex-1" />
              <button className="truncate hover:underline" onClick={() => (item.card.dbId ? nav.openRow(item.card.dbId, item.card.pageId) : nav.open(item.card.pageId))} data-testid="review-open-page">
                {item.card.pageTitle.trim() || t('notifications.untitled')}
              </button>
            </div>
            <div className="py-4">
              <CardFace card={item.card} revealed={revealed} />
            </div>
          </div>
          {!revealed ? (
            <Button size="lg" onClick={() => setRevealed(true)} data-testid="review-reveal">
              {t(item.card.kind === 'excerpt' ? 'review.session.revealExcerpt' : 'review.session.reveal')}
              <kbd className="ml-1 text-xs opacity-60">Space</kbd>
            </Button>
          ) : item.retry ? (
            <div className="grid grid-cols-2 gap-2">
              <Button variant="outline" size="lg" onClick={() => answer(1)} data-testid="review-grade-1">{t('review.session.stillForgot')}</Button>
              <Button size="lg" onClick={() => answer(3)} data-testid="review-grade-3">{t('review.session.gotIt')}</Button>
            </div>
          ) : (
            <div className="grid grid-cols-4 gap-2">
              {GRADES.map((g) => (
                <Button key={g} variant={g === 3 ? 'default' : 'outline'} className="h-auto flex-col gap-0.5 py-2" onClick={() => answer(g)} data-testid={`review-grade-${g}`}>
                  <span>
                    {t(`review.grade.${GRADE_KEY[g]}`)} <kbd className="text-xs opacity-60">{g}</kbd>
                  </span>
                  <span className="text-xs font-normal opacity-70" data-testid={`review-next-${g}`}>{intervalText(t, next![g])}</span>
                </Button>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  )
}

export function ReviewPage() {
  const t = useT()
  const nav = useNav()
  const today = useToday()
  const { cards, refresh } = useReviewCards()
  const progress = useReviewProgress()
  const [session, setSession] = useState<{ items: Item[]; states: Map<string, CardState> } | null>(null)

  // today：過了午夜到期的卡片會變
  const summary = useMemo(() => (cards ? summarize(cards, progress.states, progress.days) : null), [cards, progress.states, progress.days, today])
  const queue = useMemo(() => (cards ? reviewQueue(cards, progress.states) : []), [cards, progress.states, today])
  const decks = useMemo(() => (cards ? decksOf(cards, progress.states, (s) => isDue(s, dayOf(Date.now()))) : []), [cards, progress.states, today])

  if (session) {
    return (
      <div className="sd-review h-full overflow-auto" data-region="review" data-testid="review-page">
        <Session
          items={session.items}
          states={session.states}
          onGrade={progress.grade}
          onExit={() => {
            setSession(null)
            refresh()
          }}
        />
      </div>
    )
  }

  const start = (items: ReviewCard[]) => setSession({ items: items.map((card) => ({ card, retry: false })), states: progress.states })
  return (
    <div className="sd-review h-full overflow-auto" data-region="review" data-testid="review-page">
      <div className="mx-auto flex max-w-[920px] flex-col gap-5 px-8 py-8 max-md:px-4 max-md:py-5">
        <div className="flex flex-wrap items-center gap-3">
          <GraduationCap className="size-6 text-muted-foreground" />
          <div className="flex-1">
            <h1 className="text-2xl font-semibold">{t('review.title')}</h1>
            {progress.localOnly && <p className="text-xs text-muted-foreground" data-testid="review-local-only">{t('review.localOnly')}</p>}
          </div>
          {summary && summary.total > 0 && (
            <Button variant="ghost" size="lg" onClick={() => document.getElementById('review-howto')?.scrollIntoView({ behavior: 'smooth', block: 'center' })} data-testid="review-howto-button">
              <CircleHelp />
              {t('review.howtoButton')}
            </Button>
          )}
          {summary && summary.total > 0 && (
            <Button size="lg" disabled={queue.length === 0} onClick={() => start(queue)} data-testid="review-start">
              {queue.length ? t('review.start', { count: queue.length }) : t('review.nothingDue')}
            </Button>
          )}
        </div>

        {!summary ? (
          <p className="text-sm text-muted-foreground">{t('app.loading')}</p>
        ) : summary.total === 0 ? (
          <>
            <p className="text-sm text-muted-foreground" data-testid="review-empty">{t('review.empty')}</p>
            <HowTo />
            <Methods />
          </>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <Tile
                testId="review-tile-due"
                icon={<Brain />}
                label={t('review.tiles.due')}
                value={String(summary.due + summary.freshToday)}
                note={t('review.tiles.dueNote', { due: summary.due, fresh: summary.freshToday, done: summary.doneToday })}
              />
              <Tile testId="review-tile-streak" icon={<Flame />} label={t('review.tiles.streak')} value={t('review.interval.days', { count: summary.streak })} note={t('review.tiles.streakNote')} />
              <Tile
                testId="review-tile-retention"
                icon={<Target />}
                label={t('review.tiles.retention')}
                value={summary.retention === null ? '—' : percent(summary.retention)}
                note={summary.retention === null ? t('review.tiles.retentionNone') : t('review.tiles.retentionNote', { count: summary.reviews30, target: percent(TARGET_RETENTION) })}
              />
              <Tile
                testId="review-tile-total"
                icon={<Layers />}
                label={t('review.tiles.total')}
                value={String(summary.total)}
                note={summary.stability === null ? t('review.tiles.totalNone') : t('review.tiles.totalNote', { interval: intervalText(t, Math.max(1, Math.round(summary.stability))) })}
              />
            </div>

            <div className="grid gap-3 md:grid-cols-2">
              <Panel testId="review-forecast" title={t('review.forecast.title')} note={t('review.forecast.note')}>
                <div className="pt-5">
                  <Forecast data={summary.forecast} />
                </div>
              </Panel>
              <Panel testId="review-curve" title={t('review.curve.title')} note={t('review.curve.note')}>
                {summary.curve.length ? <ForgettingCurve data={summary.curve} /> : <p className="py-8 text-center text-sm text-muted-foreground" data-testid="review-curve-empty">{t('review.curve.empty')}</p>}
              </Panel>
              <Panel testId="review-activity" title={t('review.activity.title')} note={t('review.activity.note', { count: summary.reviews30 })}>
                <Activity data={summary.activity} />
              </Panel>
              <Panel testId="review-stages" title={t('review.stages.title')}>
                <Stages summary={summary} />
              </Panel>
            </div>

            <Panel testId="review-decks" title={t('review.decks.title')} note={t('review.decks.note')}>
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-muted-foreground">
                    <th className="pb-1 font-normal">{t('review.decks.page')}</th>
                    <th className="w-16 pb-1 text-right font-normal">{t('review.decks.due')}</th>
                    <th className="w-16 pb-1 text-right font-normal">{t('review.decks.fresh')}</th>
                    <th className="w-16 pb-1 text-right font-normal">{t('review.decks.total')}</th>
                  </tr>
                </thead>
                <tbody>
                  {decks.map((d) => (
                    <tr key={d.pageId} className="border-t" data-testid="review-deck">
                      <td className="py-1.5">
                        <button className="text-left hover:underline" onClick={() => (d.dbId ? nav.openRow(d.dbId, d.pageId) : nav.open(d.pageId))} data-testid="review-deck-open">
                          {d.title.trim() || t('notifications.untitled')}
                        </button>
                      </td>
                      <td className={cn('py-1.5 text-right tabular-nums', !d.due && 'text-muted-foreground')} data-testid="review-deck-due">{d.due}</td>
                      <td className={cn('py-1.5 text-right tabular-nums', !d.fresh && 'text-muted-foreground')}>{d.fresh}</td>
                      <td className="py-1.5 text-right tabular-nums">{d.total}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Panel>

            <HowTo />
            <Methods />
          </>
        )}
      </div>
    </div>
  )
}
