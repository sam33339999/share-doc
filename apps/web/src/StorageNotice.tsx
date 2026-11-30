import { requestPersistentStorage } from '@share-doc/host-wasm'
import { useT } from '@share-doc/i18n'
import { TriangleAlert } from 'lucide-react'
import { useEffect, useState } from 'react'

/** Web 版的資料存在瀏覽器裡；如果瀏覽器沒有答應「持久保存」，提醒使用者定期匯出。 */
export function StorageNotice() {
  const t = useT()
  const [persisted, setPersisted] = useState<boolean | null>(null)
  useEffect(() => {
    void requestPersistentStorage().then(setPersisted)
  }, [])
  if (persisted !== false) return null
  return (
    <span className="flex items-center gap-1 text-xs text-amber-600" title={t('web.notPersistedHint')} data-testid="storage-notice">
      <TriangleAlert className="size-3.5" />
      {t('web.notPersisted')}
    </span>
  )
}
