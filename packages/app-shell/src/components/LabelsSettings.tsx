// 設定「工作區 › 分類」：標籤清單（名稱、說明、顏色、參不參加自動分類、順序）。存在工作區文件，所有成員共用。
// 自動分類的開關和門檻也在這一頁（ClassifySettingsPanel）。規格見 docs/settings-and-ai-spec.md §3.4。
import { optionClass } from '@share-doc/database-view'
import { useT } from '@share-doc/i18n'
import { addLabel, deleteLabel, moveLabel, nodesWithLabel, OPTION_COLORS, updateLabel, type Label } from '@share-doc/model'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@share-doc/ui-kit/components/alert-dialog'
import { Button } from '@share-doc/ui-kit/components/button'
import { Checkbox } from '@share-doc/ui-kit/components/checkbox'
import { Input } from '@share-doc/ui-kit/components/input'
import { Popover, PopoverContent, PopoverTrigger } from '@share-doc/ui-kit/components/popover'
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { showLabel } from '../label-filter'
import { useLabelCounts, useLabels } from '../labels'
import { useWorkspace } from '../workspace-context'
import { SuggestLabels } from './SuggestLabels'
import { useReadOnly } from './SyncPanel'

export function LabelsSettings({ children }: { children?: ReactNode }) {
  const t = useT()
  const { doc } = useWorkspace()
  const readOnly = useReadOnly()
  const labels = useLabels(doc)
  const counts = useLabelCounts(doc)
  const [name, setName] = useState('')
  return (
    <div className="flex flex-col gap-4" data-testid="labels-settings">
      {children}
      <section className="flex flex-col gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">{t('labels.title')}</h3>
        <p className="text-xs text-muted-foreground">{t('labels.hint')}</p>
        {!readOnly && <SuggestLabels prominent={labels.length === 0} />}
        {labels.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('labels.empty')}</p>
        ) : (
          <ul className="flex flex-col divide-y rounded-md border" data-testid="labels-list">
            {labels.map((l, i) => (
              <LabelRow key={l.id} label={l} count={counts[l.id] ?? 0} first={i === 0} last={i === labels.length - 1} readOnly={readOnly} />
            ))}
          </ul>
        )}
        {!readOnly && (
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              if (!name.trim()) return
              addLabel(doc, { name })
              setName('')
            }}
          >
            <Input className="h-8" value={name} placeholder={t('labels.newName')} onChange={(e) => setName(e.target.value)} data-testid="labels-new-name" />
            <Button size="sm" variant="outline" type="submit" disabled={!name.trim()} data-testid="labels-add">
              <Plus />
              {t('labels.addLabel')}
            </Button>
          </form>
        )}
      </section>
    </div>
  )
}

/** 失焦或按 Enter 才寫入。 */
function CommitInput({ value, onCommit, ...props }: { value: string; onCommit: (v: string) => void } & Omit<React.ComponentProps<typeof Input>, 'value' | 'onChange'>) {
  const [v, setV] = useState(value)
  useEffect(() => setV(value), [value])
  return (
    <Input
      {...props}
      value={v}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => (v !== value ? onCommit(v) : undefined)}
      onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && e.currentTarget.blur()}
    />
  )
}

function LabelRow({ label: l, count, first, last, readOnly }: { label: Label; count: number; first: boolean; last: boolean; readOnly: boolean }) {
  const t = useT()
  const { doc } = useWorkspace()
  // 有筆記貼著時先確認（刪掉後那些筆記上的這個標籤會消失）
  const [confirmCount, setConfirmCount] = useState(0)
  return (
    <li className="flex flex-col gap-1.5 px-3 py-2" data-testid="labels-item" data-label={l.name}>
      <div className="flex items-center gap-2">
        <Popover>
          <PopoverTrigger asChild disabled={readOnly}>
            <button type="button" className={`size-5 shrink-0 rounded ${optionClass(l.color)}`} aria-label={t('labels.color')} data-testid="labels-color" />
          </PopoverTrigger>
          <PopoverContent align="start" className="w-auto flex-row gap-1 p-1.5">
            {OPTION_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                className={`size-5 rounded ${optionClass(c)} ${l.color === c ? 'ring-2 ring-foreground' : ''}`}
                aria-label={c}
                onClick={() => updateLabel(doc, l.id, { color: c })}
              />
            ))}
          </PopoverContent>
        </Popover>
        <CommitInput
          className="h-7 flex-1"
          value={l.name}
          readOnly={readOnly}
          aria-label={t('labels.name')}
          onCommit={(name) => updateLabel(doc, l.id, { name })}
          data-testid="labels-name"
        />
        <button
          type="button"
          className="shrink-0 text-xs text-muted-foreground tabular-nums underline-offset-2 hover:text-foreground hover:underline"
          title={t('labels.filter.show', { name: l.name })}
          onClick={() => showLabel(l.id)}
          data-testid="labels-count"
        >
          {t('labels.count', { count })}
        </button>
        {!readOnly && (
          <>
            <Button variant="ghost" size="icon-sm" disabled={first} aria-label={t('labels.moveUp')} onClick={() => moveLabel(doc, l.id, -1)}>
              <ArrowUp />
            </Button>
            <Button variant="ghost" size="icon-sm" disabled={last} aria-label={t('labels.moveDown')} onClick={() => moveLabel(doc, l.id, 1)}>
              <ArrowDown />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t('labels.delete')}
              onClick={() => {
                const used = nodesWithLabel(doc, l.id).length
                if (used === 0) deleteLabel(doc, l.id)
                else setConfirmCount(used)
              }}
              data-testid="labels-delete"
            >
              <Trash2 />
            </Button>
          </>
        )}
      </div>
      <CommitInput
        className="h-7 text-xs"
        value={l.description}
        readOnly={readOnly}
        placeholder={t('labels.descriptionPlaceholder')}
        aria-label={t('labels.description')}
        onCommit={(description) => updateLabel(doc, l.id, { description })}
        data-testid="labels-description"
      />
      <label className="flex items-center gap-2 text-xs text-muted-foreground">
        <Checkbox checked={l.auto} disabled={readOnly} onCheckedChange={(v) => updateLabel(doc, l.id, { auto: v === true })} data-testid="labels-auto" />
        {t('labels.autoOption')}
      </label>
      <AlertDialog open={confirmCount > 0} onOpenChange={(o) => !o && setConfirmCount(0)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('labels.delete')}</AlertDialogTitle>
            <AlertDialogDescription>{t('labels.deleteConfirm', { name: l.name, count: confirmCount })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => deleteLabel(doc, l.id)} data-testid="labels-delete-confirm">
              {t('labels.delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  )
}
