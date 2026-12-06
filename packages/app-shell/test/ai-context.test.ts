// AI 對話附上的頁面內容：筆記、HTML、資料庫（和點開的資料列）。
import { DocRegistry, type Host } from '@share-doc/host-api'
import { addOption, addProp, addRow, initDatabase, TITLE_PROP, type TreeNode } from '@share-doc/model'
import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { databaseText, gatherPageContext, MAX_CONTEXT_CHARS, rowText } from '../src/ai/context'

const node = (id: string, kind: TreeNode['kind'], title: string): TreeNode => ({ id, kind, title, parent: '', order: 'a0', trashed: false, created: 0 })

function setup(docs: Record<string, Y.Doc>, queryView: Host['queryView'] = async () => Promise.reject(new Error('no view'))) {
  const host = {
    platform: 'web',
    openDoc: async (id: string) => Y.encodeStateAsUpdate(docs[id] ?? new Y.Doc()),
    onUpdate: () => () => {},
    pushUpdate: async () => {},
    queryView,
  } as unknown as Host
  return { host, registry: new DocRegistry(host), workspace: new Y.Doc() }
}

function sampleDb() {
  const doc = new Y.Doc()
  initDatabase(doc, { title: '名稱', view: '表格' })
  const status = addProp(doc, { name: '狀態', type: 'select' })
  const todo = addOption(doc, status, '待辦')
  const sum = addProp(doc, { name: '合計', type: 'formula', formula: '1+1' })
  const r1 = addRow(doc, { [TITLE_PROP]: '買牛奶 | 兩瓶', [status]: todo })
  const r2 = addRow(doc, { [TITLE_PROP]: '寫\n週報' })
  return { doc, status, sum, r1, r2 }
}

describe('頁面內容', () => {
  it('筆記、HTML：正文；太長截斷並標記', async () => {
    const note = new Y.Doc()
    note.getText('body').insert(0, '# 標題\n內容')
    const long = new Y.Doc()
    long.getText('body').insert(0, 'x'.repeat(MAX_CONTEXT_CHARS + 5))
    const deps = setup({ n1: note, h1: long })
    expect(await gatherPageContext(deps, node('n1', 'note', ' 週會 '), null)).toEqual({ kind: 'note', title: '週會', text: '# 標題\n內容', truncated: false })
    const html = await gatherPageContext(deps, node('h1', 'html', 'page'), null)
    expect(html).toMatchObject({ kind: 'html', truncated: true })
    expect(html!.text).toHaveLength(MAX_CONTEXT_CHARS)
    expect(await gatherPageContext(deps, node('f', 'folder', 'dir'), null)).toBeNull()
    expect(await gatherPageContext(deps, undefined, null)).toBeNull()
  })

  it('HTML 頁面附帶的檔案（上傳的 zip）：只列路徑和大小，函式庫標出來，內容不放', async () => {
    const page = new Y.Doc()
    page.getText('body').insert(0, '<script type="module" src="js/app.js"></script>')
    page.getMap('site').set('bundle', {
      entry: 'index.html',
      files: {
        'vendor/three.module.js': { id: 'b'.repeat(64), mime: 'text/javascript', size: 1_200_000 },
        'js/app.js': { id: 'a'.repeat(64), mime: 'text/javascript', size: 300 },
      },
    })
    const ctx = await gatherPageContext(setup({ h1: page }), node('h1', 'html', '展示'), null)
    expect(ctx).toMatchObject({ kind: 'html', truncated: false })
    expect(ctx!.text.startsWith('<script type="module" src="js/app.js"></script>\n\n')).toBe(true)
    expect(ctx!.text).toContain('entry file (index.html)')
    expect(ctx!.text).toContain('- js/app.js (300 bytes)\n- vendor/three.module.js (1200000 bytes, library)')
  })

  it('資料庫：欄位說明＋表格，選項顯示名稱、計算型欄位用查詢結果、照檢視的順序', () => {
    const { doc, sum, r1, r2 } = sampleDb()
    const t = databaseText(doc, [], [r2, r1], { [r1]: { [sum]: { display: '2' } } })
    expect(t).toMatchObject({ shown: 2, total: 2 })
    expect(t.text).toContain('- 狀態: select (options: 待辦)')
    const rows = t.text.split('\n').filter((l) => l.startsWith('| ')).slice(2)
    expect(rows).toEqual(['| 寫 週報 |  |  |', '| 買牛奶 \\| 兩瓶 | 待辦 | 2 |'])
  })

  it('資料庫：放不下的列不放，回報放了幾列', () => {
    const { doc, r1, r2 } = sampleDb()
    const head = databaseText(doc, [], []).text.length
    const t = databaseText(doc, [], [r1, r2], {}, head + 20)
    expect(t).toMatchObject({ shown: 1, total: 2 })
  })

  it('點開的資料列：欄位一行一個，加上正文', () => {
    const { doc, r1 } = sampleDb()
    expect(rowText(doc, r1, '細節', [])).toBe('Open row: 買牛奶 | 兩瓶\n- 狀態: 待辦\n- 合計: —\n\nRow body:\n細節')
    expect(rowText(doc, 'nope', '', [])).toBeNull()
  })

  it('gatherPageContext：資料庫＋點開的資料列；查詢失敗時用存著的值', async () => {
    const { doc, r1 } = sampleDb()
    const body = new Y.Doc()
    body.getText('body').insert(0, '列的正文')
    const ctx = await gatherPageContext(setup({ db: doc, [r1]: body }), node('db', 'database', '待辦'), r1)
    expect(ctx).toMatchObject({ kind: 'database', title: '待辦', truncated: false })
    expect(ctx!.text.startsWith('Open row: 買牛奶 | 兩瓶')).toBe(true)
    expect(ctx!.text).toContain('列的正文')
    expect(ctx!.text).toContain('| 名稱 | 狀態 | 合計 |')
  })
})
