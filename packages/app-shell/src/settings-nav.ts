// 設定對話框的結構：左側大項目（依「存在哪、影響誰」分組），右側 tab。規格見 docs/settings-and-ai-spec.md §1。
//
// 開著哪一項、哪個 tab 記在這台裝置（下次打開停在同一個地方）；指令面板可以直接開到某一項（openSettings）。
import { create } from 'zustand'

/** 左欄的小標題（不能點）：這組設定存在哪、影響誰。`null` 是沒有小標題的項目（關於）。 */
export const SETTINGS_GROUPS = ['device', 'account', 'workspace'] as const
export type SettingsGroup = (typeof SETTINGS_GROUPS)[number]

export const SETTINGS_SECTIONS = [
  { id: 'personal', group: 'device', tabs: ['appearance', 'identity'] },
  { id: 'ai', group: 'device', tabs: ['generative', 'decision', 'webSearch', 'skills'] },
  { id: 'account', group: 'account', tabs: ['profile', 'tokens', 'invite'] },
  { id: 'workspace', group: 'workspace', tabs: ['people', 'labels'] },
  { id: 'about', group: null, tabs: [] },
] as const satisfies readonly { id: string; group: SettingsGroup | null; tabs: readonly string[] }[]

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]['id']
export type SettingsTabId = (typeof SETTINGS_SECTIONS)[number]['tabs'][number]

export function sectionDef(id: SettingsSectionId) {
  return SETTINGS_SECTIONS.find((s) => s.id === id)!
}

/** 合法的位置；不認得的（舊版存的、改過名的）退回第一項的第一個 tab。 */
export function normalizeNav(section: unknown, tab: unknown): { section: SettingsSectionId; tab: SettingsTabId | null } {
  const def = SETTINGS_SECTIONS.find((s) => s.id === section) ?? SETTINGS_SECTIONS[0]
  const tabs = def.tabs as readonly string[]
  return { section: def.id, tab: (tabs.includes(tab as string) ? tab : (tabs[0] ?? null)) as SettingsTabId | null }
}

/**
 * 實際要顯示的 tab：`tab` 在 `visible` 裡就用它，不然用第一個看得到的。
 * 只有一個（或沒有）看得到的 tab 時不顯示 tab 列（showBar = false）。
 */
export function resolveTab<T extends string>(visible: readonly T[], tab: string | null): { tab: T | null; showBar: boolean } {
  return { tab: (visible as readonly string[]).includes(tab ?? '') ? (tab as T) : (visible[0] ?? null), showBar: visible.length > 1 }
}

const KEY = 'sd:settings-nav'

function load() {
  try {
    const s = JSON.parse((typeof localStorage !== 'undefined' && localStorage.getItem(KEY)) || '{}') as { section?: unknown; tab?: unknown }
    return normalizeNav(s.section, s.tab)
  } catch {
    return normalizeNav(null, null)
  }
}

interface SettingsNavState {
  open: boolean
  section: SettingsSectionId
  tab: SettingsTabId | null
  setOpen(open: boolean): void
  /** 換到某一項（tab 沒給就用那一項的第一個 tab）。 */
  go(section: SettingsSectionId, tab?: SettingsTabId): void
  setTab(tab: SettingsTabId): void
}

export const useSettingsNav = create<SettingsNavState>((set, get) => {
  const save = (section: SettingsSectionId, tab: SettingsTabId | null) => {
    if (typeof localStorage !== 'undefined') localStorage.setItem(KEY, JSON.stringify({ section, tab }))
    set({ section, tab })
  }
  return {
    open: false,
    ...load(),
    setOpen: (open) => set({ open }),
    go: (section, tab) => {
      const n = normalizeNav(section, tab)
      save(n.section, n.tab)
    },
    setTab: (tab) => save(get().section, tab),
  }
})

/** 打開設定；有給位置就直接開到那裡。 */
export function openSettings(section?: SettingsSectionId, tab?: SettingsTabId) {
  const nav = useSettingsNav.getState()
  if (section) nav.go(section, tab)
  nav.setOpen(true)
}
