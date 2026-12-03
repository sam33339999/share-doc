import { describe, expect, it } from 'vitest'
import zhTW from '../../i18n/src/locales/zh-TW.json'
import en from '../../i18n/src/locales/en.json'
import { normalizeNav, resolveTab, SETTINGS_GROUPS, SETTINGS_SECTIONS } from '../src/settings-nav'

describe('設定的位置', () => {
  it('不認得的項目退回第一項的第一個 tab', () => {
    expect(normalizeNav('nope', 'x')).toEqual({ section: 'personal', tab: 'appearance' })
    expect(normalizeNav(undefined, undefined)).toEqual({ section: 'personal', tab: 'appearance' })
  })
  it('項目對、tab 不對時用那一項的第一個 tab', () => {
    expect(normalizeNav('account', 'people')).toEqual({ section: 'account', tab: 'profile' })
    expect(normalizeNav('account', 'tokens')).toEqual({ section: 'account', tab: 'tokens' })
  })
  it('沒有 tab 的項目', () => {
    expect(normalizeNav('about', 'tokens')).toEqual({ section: 'about', tab: null })
  })
})

describe('要顯示的 tab', () => {
  it('記住的 tab 看不到（例如不是管理員）時用第一個', () => {
    expect(resolveTab(['profile', 'tokens'], 'invite')).toEqual({ tab: 'profile', showBar: true })
  })
  it('只有一個 tab 時不顯示 tab 列', () => {
    expect(resolveTab(['people'], 'people')).toEqual({ tab: 'people', showBar: false })
  })
  it('沒有 tab', () => {
    expect(resolveTab([], null)).toEqual({ tab: null, showBar: false })
  })
})

describe('每種語言都有名稱', () => {
  for (const [lang, dict] of Object.entries({ 'zh-TW': zhTW, en })) {
    const s = dict.settings as unknown as { groups: Record<string, string>; sections: Record<string, string>; tabs: Record<string, string> }
    it(lang, () => {
      for (const g of SETTINGS_GROUPS) expect(s.groups[g], `groups.${g}`).toBeTruthy()
      for (const sec of SETTINGS_SECTIONS) {
        expect(s.sections[sec.id], `sections.${sec.id}`).toBeTruthy()
        for (const tab of sec.tabs) expect(s.tabs[tab], `tabs.${tab}`).toBeTruthy()
      }
    })
  }
})
