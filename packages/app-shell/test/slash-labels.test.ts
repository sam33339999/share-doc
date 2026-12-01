// `/` 選單的每個指令、每個分組，在每種語言都要有名稱（漏了會直接顯示 key，例如「slash.commands.xxx」）。
// 放在 app-shell：editor 不依賴 i18n，只有這裡兩邊都看得到。
import { SLASH_COMMANDS } from '@share-doc/editor'
import { LANGUAGES, resources } from '@share-doc/i18n'
import { describe, expect, it } from 'vitest'

const ids = SLASH_COMMANDS.map((c) => c.id)
const sections = [...new Set(SLASH_COMMANDS.map((c) => c.section))]

describe.each(LANGUAGES)('/ 選單的名稱（%s）', (lng) => {
  const slash = resources[lng].translation.slash as { commands: Record<string, unknown>; sections: Record<string, unknown> }

  it.each(ids)('指令 %s 有名稱', (id) => {
    expect(slash.commands[id]).toEqual(expect.stringMatching(/\S/))
  })

  it.each(sections)('分組 %s 有名稱', (section) => {
    expect(slash.sections[section]).toEqual(expect.stringMatching(/\S/))
  })

  it('沒有已經刪掉的指令還留著名稱', () => {
    expect(Object.keys(slash.commands).sort()).toEqual([...ids].sort())
  })
})
