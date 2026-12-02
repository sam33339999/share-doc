import { LANGUAGES } from '@share-doc/i18n'
import { createNode } from '@share-doc/model'
import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { formatKey, SHORTCUTS } from '../src/shortcuts'
import { findWelcomePage, WELCOME, welcomeFor } from '../src/welcome'
import { readTree, trashNode } from '@share-doc/model'

describe.each(LANGUAGES)('「開始使用」（%s）', (lng) => {
  const { title, body } = WELCOME[lng]

  it('有標題和內容', () => {
    expect(title).toMatch(/\S/)
    expect(body.length).toBeGreaterThan(200)
  })

  it('介紹指令面板、快捷鍵總覽、/ 選單和 [[', () => {
    expect(body).toContain(formatKey(SHORTCUTS.palette.keys[0]!, false))
    expect(body).toContain(formatKey(SHORTCUTS.switcher.keys[0]!, false))
    expect(body).toContain(formatKey(SHORTCUTS.search.keys[0]!, false))
    expect(body).toContain(formatKey(SHORTCUTS.togglePreview.keys[0]!, false))
    expect(body).toContain('`?`')
    expect(body).toContain('`/`')
    expect(body).toContain('`[[`')
  })
})

describe('找「開始使用」', () => {
  it('沒有的語言用繁體中文', () => {
    expect(welcomeFor('fr')).toBe(WELCOME['zh-TW'])
    expect(welcomeFor('en')).toBe(WELCOME.en)
  })

  it('找得到同名的筆記；移到垃圾桶就不算', () => {
    const doc = new Y.Doc()
    expect(findWelcomePage(readTree(doc), 'zh-TW')).toBeNull()
    const id = createNode(doc, { kind: 'note', title: '開始使用' })
    expect(findWelcomePage(readTree(doc), 'zh-TW')?.id).toBe(id)
    trashNode(doc, id)
    expect(findWelcomePage(readTree(doc), 'zh-TW')).toBeNull()
  })
})
