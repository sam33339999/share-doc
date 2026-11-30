import type { FormulaCheck } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import {
  addOption, addProp, deleteOption, PROP_TYPES, readProps, ROLLUP_FNS, updateOption, updateProp,
  type PropDef, type PropType, type RollupFn,
} from '@share-doc/model'
import { Button } from '@share-doc/ui-kit/components/button'
import { Checkbox } from '@share-doc/ui-kit/components/checkbox'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@share-doc/ui-kit/components/dialog'
import { Input } from '@share-doc/ui-kit/components/input'
import { Label } from '@share-doc/ui-kit/components/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@share-doc/ui-kit/components/select'
import { Textarea } from '@share-doc/ui-kit/components/textarea'
import { X } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { OptionBadge } from './cells'
import { useDb } from './context'

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label>{label}</Label>
      {children}
    </div>
  )
}

function SimpleSelect({ value, onChange, items, testId, placeholder }: {
  value: string | undefined
  onChange: (v: string) => void
  items: { value: string; label: string }[]
  testId?: string
  placeholder?: string
}) {
  return (
    <Select value={value ?? ''} onValueChange={onChange}>
      <SelectTrigger className="w-full" data-testid={testId}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {items.map((i) => (
          <SelectItem key={i.value} value={i.value}>
            {i.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function FormulaEditor({ value, onChange, props }: { value: string; onChange: (v: string) => void; props: PropDef[] }) {
  const t = useT()
  const { host, registry, dbId } = useDb()
  const [check, setCheck] = useState<FormulaCheck | null>(null)
  useEffect(() => {
    if (!value.trim()) {
      setCheck(null)
      return
    }
    const timer = setTimeout(async () => {
      await registry.flush()
      setCheck(await host.checkFormula(dbId, value))
    }, 200)
    return () => clearTimeout(timer)
  }, [value, host, registry, dbId])
  return (
    <Field label={t('database.formula')}>
      <Textarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="min-h-20 font-mono text-sm"
        placeholder={t('database.formulaHelp')}
        data-testid="formula-input"
        spellCheck={false}
      />
      <div className="text-xs" data-testid="formula-status">
        {check && (check.ok ? <span className="text-green-600">✓ {t('database.formulaOk')}</span> : <span className="text-destructive">⚠ {check.error}{check.pos !== undefined ? `（第 ${check.pos + 1} 個字）` : ''}</span>)}
      </div>
      <div className="flex flex-wrap gap-1">
        <span className="text-xs text-muted-foreground">{t('database.insertProp')}：</span>
        {props.map((p) => (
          <button key={p.id} type="button" className="rounded bg-muted px-1.5 text-xs hover:bg-accent" onClick={() => onChange(`${value}prop("${p.name}")`)}>
            {p.name}
          </button>
        ))}
      </div>
    </Field>
  )
}

/** 新增或編輯欄位。propId 為 null 時是新增。 */
export function PropertyDialog({ propId, open, onClose }: { propId: string | null; open: boolean; onClose: () => void }) {
  const t = useT()
  const { doc, props, databases, dbId, targets } = useDb()
  const existing = propId ? props.find((p) => p.id === propId) : undefined
  const [name, setName] = useState('')
  const [type, setType] = useState<PropType>('text')
  const [target, setTarget] = useState<string | undefined>()
  const [rollup, setRollup] = useState<{ relation?: string; target?: string; fn: RollupFn }>({ fn: 'count' })
  const [formula, setFormula] = useState('')
  const [single, setSingle] = useState(false)
  const [newOption, setNewOption] = useState('')

  useEffect(() => {
    if (!open) return
    setName(existing?.name ?? '')
    setType(existing?.type ?? 'text')
    setTarget(existing?.target)
    setRollup(existing?.rollup ?? { fn: 'count' })
    setFormula(existing?.formula ?? '')
    setSingle(existing?.limit === 1)
    setNewOption('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, propId])

  const relationProps = props.filter((p) => p.type === 'relation' && p.target)
  const rollupTargetDoc = rollup.relation ? targets.get(relationProps.find((p) => p.id === rollup.relation)?.target ?? '') : undefined
  const rollupTargetProps = rollupTargetDoc ? readProps(rollupTargetDoc) : []

  const save = () => {
    const patch: Partial<PropDef> = { name: name.trim() || t(`database.types.${type}`), type }
    if (type === 'relation') patch.target = target
    // 明確寫 undefined，取消勾選或換成別的型別時會把舊設定刪掉
    patch.limit = type === 'relation' && single ? 1 : undefined
    if (type === 'rollup' && rollup.relation && rollup.target) patch.rollup = { relation: rollup.relation, target: rollup.target, fn: rollup.fn }
    if (type === 'formula') patch.formula = formula
    if (existing) updateProp(doc, existing.id, patch)
    else addProp(doc, { ...patch, name: patch.name!, type })
    onClose()
  }

  const isTitle = existing?.type === 'title'
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg" data-testid="property-dialog">
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault()
            save()
          }}
        >
          <DialogHeader>
            <DialogTitle>{existing ? t('database.editProp') : t('database.newProp')}</DialogTitle>
          </DialogHeader>
          <Field label={t('database.propName')}>
            <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} data-testid="prop-name" />
          </Field>
          {!isTitle && (
            <Field label={t('database.propType')}>
              <SimpleSelect
                testId="prop-type"
                value={type}
                onChange={(v) => setType(v as PropType)}
                items={PROP_TYPES.map((p) => ({ value: p, label: t(`database.types.${p}`) }))}
              />
            </Field>
          )}
          {existing && (type === 'select' || type === 'multi_select') && (
            <Field label={t('database.options')}>
              <div className="flex flex-col gap-1">
                {existing.options.map((o) => (
                  <div key={o.id} className="flex items-center gap-2">
                    <OptionBadge name={o.name} color={o.color} className="shrink-0" />
                    <Input className="h-7" defaultValue={o.name} onBlur={(e) => e.target.value.trim() && updateOption(doc, existing.id, o.id, { name: e.target.value.trim() })} />
                    <Button type="button" variant="ghost" size="icon-xs" onClick={() => deleteOption(doc, existing.id, o.id)} aria-label={t('database.remove')}>
                      <X />
                    </Button>
                  </div>
                ))}
                <div className="flex gap-2">
                  <Input className="h-7" value={newOption} placeholder={t('database.optionName')} onChange={(e) => setNewOption(e.target.value)} />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!newOption.trim()}
                    onClick={() => {
                      addOption(doc, existing.id, newOption.trim())
                      setNewOption('')
                    }}
                  >
                    {t('database.addOption')}
                  </Button>
                </div>
              </div>
            </Field>
          )}
          {type === 'relation' && (
            <Field label={t('database.relationTarget')}>
              <SimpleSelect testId="relation-target" value={target} onChange={setTarget} items={databases.map((d) => ({ value: d.id, label: d.id === dbId ? `${d.title}（本身）` : d.title }))} />
              <label className="flex items-center gap-2 pt-1 text-sm">
                <Checkbox checked={single} onCheckedChange={(c) => setSingle(c === true)} data-testid="relation-single" />
                {t('database.relationSingle')}
              </label>
            </Field>
          )}
          {type === 'rollup' && (
            <>
              <Field label={t('database.rollupRelation')}>
                <SimpleSelect testId="rollup-relation" value={rollup.relation} onChange={(v) => setRollup({ ...rollup, relation: v, target: undefined })} items={relationProps.map((p) => ({ value: p.id, label: p.name }))} />
              </Field>
              <Field label={t('database.rollupTarget')}>
                <SimpleSelect testId="rollup-target" value={rollup.target} onChange={(v) => setRollup({ ...rollup, target: v })} items={rollupTargetProps.map((p) => ({ value: p.id, label: p.name }))} />
              </Field>
              <Field label={t('database.rollupFn')}>
                <SimpleSelect testId="rollup-fn" value={rollup.fn} onChange={(v) => setRollup({ ...rollup, fn: v as RollupFn })} items={ROLLUP_FNS.map((f) => ({ value: f, label: t(`database.fns.${f}`) }))} />
              </Field>
            </>
          )}
          {type === 'formula' && <FormulaEditor value={formula} onChange={setFormula} props={props.filter((p) => p.id !== propId)} />}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" data-testid="prop-save">
              {t('common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
