// 設定右側的 tab 列：看得到的 tab 只有一個時不顯示 tab 列，直接顯示內容。
import { useT } from '@share-doc/i18n'
import { Tabs, TabsList, TabsTrigger } from '@share-doc/ui-kit/components/tabs'
import type { ReactNode } from 'react'
import { resolveTab, useSettingsNav, type SettingsTabId } from '../settings-nav'

export function SettingsTabs<T extends SettingsTabId>({ tabs, children }: { tabs: readonly T[]; children: (tab: T) => ReactNode }) {
  const t = useT()
  const stored = useSettingsNav((s) => s.tab)
  const setTab = useSettingsNav((s) => s.setTab)
  const { tab, showBar } = resolveTab(tabs, stored)
  if (!tab) return null
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      {showBar && (
        <Tabs value={tab} onValueChange={(v) => setTab(v as T)}>
          <TabsList variant="line" className="w-full justify-start border-b pb-1" data-testid="settings-tabs">
            {tabs.map((id) => (
              <TabsTrigger key={id} value={id} className="flex-none px-2" data-testid={`settings-tab-${id}`}>
                {t(`settings.tabs.${id as SettingsTabId}`)}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      )}
      <div className="flex flex-col gap-4" data-testid={`settings-panel-${tab}`}>
        {children(tab)}
      </div>
    </div>
  )
}
