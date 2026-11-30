import { describe, expect, it } from 'vitest'
import en from '../src/locales/en.json'
import zhTW from '../src/locales/zh-TW.json'
import { initI18n, t } from '../src'

function keys(o: object, prefix = ''): string[] {
  return Object.entries(o).flatMap(([k, v]) =>
    typeof v === 'object' && v ? keys(v, `${prefix}${k}.`) : [`${prefix}${k}`],
  )
}

describe('i18n', () => {
  it('每種語言的 key 完全一致', () => {
    expect(keys(en).sort()).toEqual(keys(zhTW).sort())
  })
  it('預設是繁體中文，支援插值', () => {
    initI18n()
    expect(t('workspace.default')).toBe('我的工作區')
    expect(t('error.generic', { message: 'x' })).toBe('發生錯誤：x')
  })
})
