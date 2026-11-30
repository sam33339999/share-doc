import { Button } from '@share-doc/ui-kit/components/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@share-doc/ui-kit/components/dialog'
import { Input } from '@share-doc/ui-kit/components/input'
import { useT } from '@share-doc/i18n'
import { useEffect, useState } from 'react'

export function PromptDialog(props: {
  open: boolean
  title: string
  initial?: string
  placeholder?: string
  confirmLabel?: string
  onClose: () => void
  onSubmit: (value: string) => void
}) {
  const t = useT()
  const [value, setValue] = useState(props.initial ?? '')
  useEffect(() => {
    if (props.open) setValue(props.initial ?? '')
  }, [props.open, props.initial])
  return (
    <Dialog open={props.open} onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (!value.trim()) return
            props.onSubmit(value.trim())
            props.onClose()
          }}
          className="flex flex-col gap-4"
        >
          <DialogHeader>
            <DialogTitle>{props.title}</DialogTitle>
          </DialogHeader>
          <Input autoFocus value={value} placeholder={props.placeholder} onChange={(e) => setValue(e.target.value)} />
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={props.onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={!value.trim()}>
              {props.confirmLabel ?? t('common.ok')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
