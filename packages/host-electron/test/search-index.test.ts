// 搜尋索引存進 SQLite：關閉 App（dispose）時存起來，重新開啟後搜得到，之後改的也搜得到。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, expect, it } from 'vitest'
import * as Y from 'yjs'
import { DocRegistry } from '@share-doc/host-api'
import { DesktopBackend } from '../src/backend'
import { dispatch } from '../src/bridge'
import { createElectronHost } from '../src/renderer'

const dir = mkdtempSync(join(tmpdir(), 'sd-search-index-'))
afterAll(() => {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* Windows 上還開著的 SQLite 刪不掉 */
  }
})

const hostOf = (backend: DesktopBackend) =>
  createElectronHost({
    call: async (m, ...a) => structuredClone(await dispatch(backend, m, structuredClone(a))),
    onUpdate: (cb) => backend.onUpdate(cb),
    onSyncStatus: (cb) => backend.onSyncStatus(cb),
    onAwareness: (cb) => backend.onAwareness(cb),
  })

it('關閉時存索引，重新開啟後沿用', async () => {
  const backend = new DesktopBackend(dir)
  const host = hostOf(backend)
  const w = await host.createWorkspace('w')
  await host.openWorkspace(w.id)
  const reg = new DocRegistry(host)
  const tree = await reg.acquire('workspace')
  const m = new Y.Map<unknown>()
  tree.getMap<Y.Map<unknown>>('nodes').set('n1', m)
  m.set('kind', 'note')
  m.set('title', '週會紀錄')
  m.set('parent', '')
  m.set('order', 'a0')
  m.set('trashed', false)
  ;(await reg.acquire('n1')).getText('body').insert(0, '討論 CRDT 同步')
  await reg.flush()
  expect(backend.saveSearchIndex()).toBe(false) // 還沒用過搜尋：不用存
  expect((await host.search('crdt')).map((h) => h.id)).toEqual(['n1'])
  backend.dispose()

  const file = join(dir, 'workspaces', w.id, 'workspace.sqlite')
  const sql = new DatabaseSync(file, { readOnly: true })
  expect((sql.prepare('SELECT count(*) AS n FROM search_index').get() as { n: number }).n).toBe(1)
  sql.close()

  const again = new DesktopBackend(dir)
  const host2 = hostOf(again)
  await host2.openWorkspace(w.id)
  expect((await host2.search('同步')).map((h) => h.id)).toEqual(['n1'])
  const reg2 = new DocRegistry(host2)
  ;(await reg2.acquire('n1')).getText('body').insert(0, '新的關鍵字 ')
  await reg2.flush()
  expect((await host2.search('關鍵字')).map((h) => h.id)).toEqual(['n1'])
  expect(again.saveSearchIndex()).toBe(true)
  again.dispose()
})
