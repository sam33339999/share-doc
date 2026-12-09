// 「用 AI 出卡片」的對話框：把選取的文字交給生成模型，列出建議的卡片，可以改、可以刪，按確定才寫進筆記。
// 入口：編輯器選取文字的工具列、書的閱讀器選取文字（見 editor-setup.tsx、Books.tsx）。產生的規則在 ai/cards.ts。
import { useT } from '@share-doc/i18n'
import { lineCard } from '@share-doc/model'
import { Button } from '@share-doc/ui-kit/components/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@share-doc/ui-kit/components/dialog'
import { Input } from '@share-doc/ui-kit/components/input'
import { Loader2, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { create } from 'zustand'
import { generateCards } from '../ai/cards'
import { useGenerativeReady } from '../ai/hooks'
import { runCommand } from '../commands'
import { useHost } from '../host-context'

export interface CardsRequest {
  /** 要出題的文字。 */
  text: string
  /** 使用者確定之後把卡片（每張一行）寫進筆記；回傳要顯示的訊息。 */
  save: (cards: string[]) => Promise<string> | string
}

/** 目前的請求（null = 沒有開）。編輯器的工具列不在 React 裡，所以用 store。 */
export const useCardsDraft = create<{ request: CardsRequest | null; seq: number }>(() => ({ request: null, seq: 0 }))

/** 請 AI 把這段文字出成卡片（打開對話框）。 */
export function draftCards(request: CardsRequest) {
  if (!request.text.trim()) return
  useCardsDraft.setState((s) => ({ request, seq: s.seq + 1 }))
}

type Status = 'setup' | 'loading' | 'ready' | 'error'

export function CardsDialog() {
  const t = useT()
  const { host } = useHost()
  const { request, seq } = useCardsDraft()
  const { state, conn } = useGenerativeReady()
  const [status, setStatus] = useState<Status>('loading')
  const [cards, setCards] = useState<string[]>([])
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const close = () => useCardsDraft.setState({ request: null })

  // 每個請求只問一次（seq）；連線還沒讀到時等它
  useEffect(() => {
    if (!request || state === 'loading') return
    setCards([])
    setError('')
    if (state === 'setup') return setStatus('setup')
    let alive = true
    setStatus('loading')
    generateCards(host, conn, request.text).then(
      (list) => alive && (setCards(list), setStatus('ready')),
      (e: unknown) => alive && (setError(e instanceof Error ? e.message : String(e)), setStatus('error')),
    )
    return () => {
      alive = false
    }
    // conn 每次 render 都是新物件；同一個請求不重問
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seq, state === 'loading', state === 'setup', host])

  const valid = cards.map((c) => c.trim()).filter((c) => lineCard(c))
  const save = async () => {
    if (!request || !valid.length) return
    setSaving(true)
    try {
      toast.success(await request.save(valid))
      close()
    } catch (e) {
      toast.error(t('error.generic', { message: String(e) }))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={!!request} onOpenChange={(open) => !open && close()}>
      <DialogContent className="sm:max-w-xl" data-testid="cards-dialog">
        <DialogHeader>
          <DialogTitle>{t('review.ai.title')}</DialogTitle>
          <DialogDescription>{t('review.ai.description')}</DialogDescription>
        </DialogHeader>
        {status === 'setup' ? (
          <div className="flex flex-col items-start gap-2 text-sm" data-testid="cards-setup">
            <p className="text-muted-foreground">{t('review.ai.setup')}</p>
            <Button size="sm" onClick={() => (close(), runCommand('aiSettings'))} data-testid="cards-open-settings">{t('ai.chat.openSettings')}</Button>
          </div>
        ) : status === 'loading' ? (
          <p className="flex items-center gap-2 py-6 text-sm text-muted-foreground" data-testid="cards-loading">
            <Loader2 className="size-4 animate-spin" />
            {t('review.ai.loading')}
          </p>
        ) : status === 'error' ? (
          <p className="text-sm text-destructive" data-testid="cards-error">{error}</p>
        ) : cards.length === 0 ? (
          <p className="py-4 text-sm text-muted-foreground" data-testid="cards-none">{t('review.ai.none')}</p>
        ) : (
          <ul className="flex max-h-[50vh] flex-col gap-1.5 overflow-auto pr-1">
            {cards.map((c, i) => (
              <li key={i} className="flex items-center gap-1" data-testid="cards-item">
                <Input
                  value={c}
                  onChange={(e) => setCards((list) => list.map((x, j) => (j === i ? e.target.value : x)))}
                  aria-invalid={!lineCard(c.trim()) || undefined}
                  aria-label={t('review.ai.card', { n: i + 1 })}
                  data-testid="cards-input"
                />
                <Button variant="ghost" size="icon-sm" aria-label={t('review.ai.remove')} onClick={() => setCards((list) => list.filter((_, j) => j !== i))} data-testid="cards-remove">
                  <Trash2 />
                </Button>
              </li>
            ))}
          </ul>
        )}
        {status === 'ready' && cards.length > 0 && <p className="text-xs text-muted-foreground">{t('review.ai.hint', { l: '{{', r: '}}' })}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={close}>{t('review.ai.cancel')}</Button>
          <Button onClick={() => void save()} disabled={status !== 'ready' || !valid.length || saving} data-testid="cards-save">
            {t('review.ai.save', { count: valid.length })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
