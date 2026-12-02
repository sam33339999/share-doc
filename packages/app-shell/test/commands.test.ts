// 指令面板的每個指令、每個分組，快捷鍵總覽的每一項、每個分組，在每種語言都要有名稱（漏了會直接顯示 key）。
import { LANGUAGES, resources } from '@share-doc/i18n'
import { describe, expect, it } from 'vitest'
import { COMMAND_GROUPS, commandScore, COMMANDS, PALETTE_GROUPS, rankCommands } from '../src/commands'
import { SHORTCUT_GROUPS, SHORTCUTS } from '../src/shortcuts'

const commandIds = COMMANDS.map((c) => c.id)
const shortcutIds = Object.keys(SHORTCUTS)

describe('指令清單', () => {
  it('id 不重複', () => {
    expect(new Set(commandIds).size).toBe(commandIds.length)
  })

  it('指令的分組都在指令面板的分組裡', () => {
    for (const g of COMMAND_GROUPS) expect(PALETTE_GROUPS).toContain(g)
  })

  it.each(COMMANDS.map((c) => [c.id, c.keywords] as const))('%s 有英文關鍵字（中文介面也能用英文搜）', (_id, keywords) => {
    expect(keywords).toMatch(/^[a-z0-9 ]+$/)
  })
})

describe.each(LANGUAGES)('指令面板和快捷鍵的名稱（%s）', (lng) => {
  const tr = resources[lng].translation as unknown as {
    commands: { items: Record<string, unknown>; groups: Record<string, unknown> } & Record<string, unknown>
    shortcuts: { items: Record<string, unknown>; groups: Record<string, unknown>; keys: Record<string, unknown> } & Record<string, unknown>
  }

  it.each(commandIds)('指令 %s 有名稱', (id) => {
    expect(tr.commands.items[id]).toEqual(expect.stringMatching(/\S/))
  })

  it.each([...PALETTE_GROUPS])('指令面板的分組 %s 有名稱', (g) => {
    expect(tr.commands.groups[g]).toEqual(expect.stringMatching(/\S/))
  })

  it.each(shortcutIds)('快捷鍵 %s 有名稱', (id) => {
    expect(tr.shortcuts.items[id]).toEqual(expect.stringMatching(/\S/))
  })

  it.each([...SHORTCUT_GROUPS])('快捷鍵的分組 %s 有名稱', (g) => {
    expect(tr.shortcuts.groups[g]).toEqual(expect.stringMatching(/\S/))
  })

  it('其他文字都有', () => {
    for (const k of ['title', 'description', 'placeholder', 'empty', 'footer', 'insert', 'addComment', 'findPage', 'searchContent']) {
      expect(tr.commands[k], `commands.${k}`).toEqual(expect.stringMatching(/\S/))
    }
    for (const k of ['title', 'description', 'openPalette', 'or']) expect(tr.shortcuts[k], `shortcuts.${k}`).toEqual(expect.stringMatching(/\S/))
    for (const k of ['click', 'middleClick', 'space']) expect(tr.shortcuts.keys[k], `shortcuts.keys.${k}`).toEqual(expect.stringMatching(/\S/))
  })

  it('沒有已經刪掉的指令、快捷鍵還留著名稱', () => {
    expect(Object.keys(tr.commands.items).sort()).toEqual([...commandIds].sort())
    expect(Object.keys(tr.shortcuts.items).sort()).toEqual([...shortcutIds].sort())
  })
})

describe('指令面板的搜尋', () => {
  const items = [
    { key: 'toggleSidebar', label: '收起／展開側欄', keywords: 'sidebar collapse expand hide show tree' },
    { key: 'newDatabase', label: '新增資料庫', keywords: 'new database table create add' },
    { key: 'insert:table', label: '插入：表格', keywords: 'insert table grid | |' },
    { key: 'insert:h1', label: '插入：標題 1', keywords: 'insert h1 heading title #' },
    { key: 'insert:h3', label: '插入：標題 3', keywords: 'insert h3 heading ###' },
    { key: 'modeSplit', label: '切換成分割模式', keywords: 'split side by side mode view' },
    { key: 'comments', label: '打開留言', keywords: 'comments discussion threads panel open' },
    { key: 'edit:comment', label: '對選取的文字留言', keywords: 'comment annotate selection' },
  ]
  const keys = (q: string) => rankCommands(items, q).map((i) => i.key)

  it('沒打字：全部，照原本的順序', () => {
    expect(keys('  ')).toEqual(items.map((i) => i.key))
  })

  it('中文名稱的一部分', () => {
    expect(keys('分割')).toEqual(['modeSplit'])
    expect(keys('留言')).toEqual(['comments', 'edit:comment'])
  })

  it('英文關鍵字：不做模糊比對（table 不會找到 toggle sidebar）', () => {
    expect(keys('split')).toEqual(['modeSplit'])
    expect(keys('table').sort()).toEqual(['insert:table', 'newDatabase'].sort())
  })

  it('好幾個字：每個都要符合', () => {
    expect(keys('標題 3')).toEqual(['insert:h3'])
    expect(keys('heading h3')).toEqual(['insert:h3'])
    expect(keys('表格 sidebar')).toEqual([])
  })

  it('名稱開頭符合的排前面', () => {
    expect(commandScore(items[1]!, '新增')).toBeGreaterThan(commandScore(items[1]!, '資料庫'))
    expect(commandScore(items[2]!, 'table')).toBeGreaterThan(0)
  })
})
