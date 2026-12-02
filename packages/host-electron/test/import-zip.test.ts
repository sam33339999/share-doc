// 桌面版直接選 Notion 匯出的 zip（外層 zip 裡還有 Part-N.zip）：解開、轉成資料庫。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { afterAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { DesktopBackend } from '../src/backend'

const dirs: string[] = []
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p))
  dirs.push(d)
  return d
}
afterAll(() =>
  dirs.forEach((d) => {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      /* Windows 上 SQLite 檔可能還開著 */
    }
  }),
)

const ID = (n: number) => `0123456789abcdef0123456789abcd${String(n).padStart(2, '0')}`

describe('匯入 Notion 的 zip', () => {
  it('巢狀的 Part zip 解開後匯入成筆記和資料庫', () => {
    const part = zipSync({
      [`首頁 ${ID(1)}.md`]: strToU8(`# 首頁\n\n看 [任務](%E4%BB%BB%E5%8B%99%20${ID(2)}.csv)`),
      [`任務 ${ID(2)}.csv`]: strToU8('﻿Name,Status\n寫文件,Done\n'),
      [`任務 ${ID(2)}/寫文件 ${ID(3)}.md`]: strToU8('# 寫文件\n\nStatus: Done\n\n內容'),
    })
    const zip = join(tmp('sd-notion-zip-'), 'Export-abc.zip')
    writeFileSync(zip, zipSync({ 'Export-abc-Part-1.zip': part }))

    const files = DesktopBackend.readDir(zip)
    expect(files.map((f) => f.path).sort()).toEqual([`任務 ${ID(2)}.csv`, `任務 ${ID(2)}/寫文件 ${ID(3)}.md`, `首頁 ${ID(1)}.md`])
    expect(DesktopBackend.folderName(zip)).toBe('Export-abc')

    const backend = new DesktopBackend(tmp('sd-notion-data-'))
    const { report } = backend.importFiles('Notion', files)
    expect(report).toMatchObject({ notes: 1, databases: 1, rows: 1, warnings: [] })

    const doc = (id: string) => {
      const d = new Y.Doc()
      Y.applyUpdate(d, backend.openDoc(id))
      return d
    }
    const nodes = [...doc('workspace').getMap<Y.Map<unknown>>('nodes').entries()].map(([id, m]) => ({ id, title: m.get('title'), kind: m.get('kind') }))
    const home = nodes.find((n) => n.title === '首頁')!
    expect(doc(home.id).getText('body').toString()).toBe('看 [[任務]]')
    const db = nodes.find((n) => n.title === '任務')!
    expect(db.kind).toBe('database')
    const schema = doc(db.id).getMap<Y.Map<unknown>>('schema')
    const status = [...schema.values()].find((p) => p.get('name') === 'Status')!
    expect(status.get('type')).toBe('select')
  })
})
