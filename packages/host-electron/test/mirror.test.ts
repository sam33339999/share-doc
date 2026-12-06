// 鏡像資料夾：修改後寫出 Markdown；改名、刪除會同步；不會動到使用者自己的檔案。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DocRegistry } from '@share-doc/host-api'
import { afterAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { DesktopBackend } from '../src/backend'
import { MirrorWriter } from '../src/mirror'
import { dispatch } from '../src/bridge'
import { createElectronHost } from '../src/renderer'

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

async function setup(mirrorDir: string) {
  const backend = new DesktopBackend(tmp('sd-mirror-data-'))
  const dialogs = { pickExportDir: async () => null, pickImportDir: async () => null, pickMirrorDir: async () => mirrorDir }
  const host = createElectronHost({
    call: async (m, ...a) => structuredClone(await dispatch(backend, m, structuredClone(a), dialogs)),
    onUpdate: (cb) => backend.onUpdate(cb),
  })
  const ws = await host.createWorkspace('鏡像')
  await host.openWorkspace(ws.id)
  const reg = new DocRegistry(host)
  const tree = await reg.acquire('workspace')
  const node = (id: string, title: string, kind = 'note', parent = '') => {
    const m = new Y.Map<unknown>()
    tree.getMap('nodes').set(id, m)
    m.set('kind', kind)
    m.set('title', title)
    m.set('parent', parent)
    m.set('order', 'a0')
    m.set('trashed', false)
    return m
  }
  return { backend, host, reg, tree, node }
}

describe('鏡像資料夾', () => {
  it('HTML 頁面附帶的檔案：路徑不是內容雜湊，重新上傳換了內容要重寫；沒換的不重寫', () => {
    const dir = tmp('sd-mirror-site-')
    const blobs: Record<string, Uint8Array> = { a1: Buffer.from('v1'), a2: Buffer.from('v2'), ['f'.repeat(64)]: Buffer.from('img') }
    let assets = [{ blobId: 'a1', path: '展示.site/js/app.js' }, { blobId: 'f'.repeat(64), path: `assets/${'f'.repeat(64)}.png` }]
    let reads = 0
    const w = new MirrorWriter(dir, () => ({
      exportWorkspace: () => ({ files: [{ path: '展示.site/index.html', data: Buffer.from('<p>') }], assets }),
      getBlob: (id) => (reads++, blobs[id] ? { data: blobs[id] } : null),
    }))
    expect(w.flush()).toMatchObject({ written: 3 })
    expect(readFileSync(join(dir, '展示.site/js/app.js'), 'utf8')).toBe('v1')
    reads = 0
    expect(w.flush()).toMatchObject({ written: 0 })
    expect(reads).toBe(0)
    assets = [{ blobId: 'a2', path: '展示.site/js/app.js' }, assets[1]!]
    expect(w.flush()).toMatchObject({ written: 1 })
    expect(readFileSync(join(dir, '展示.site/js/app.js'), 'utf8')).toBe('v2')
    w.dispose()
  })

  it('寫出 Markdown；改名、刪除、資料夾都跟著變；關閉後不再寫', async () => {
    const dir = join(tmp('sd-mirror-'), 'out') // 還不存在的資料夾也可以
    const { backend, host, reg, tree, node } = await setup(dir)
    expect(await host.getMirror()).toBeNull()

    const n1 = node('n1', '第一篇')
    ;(await reg.acquire('n1')).getText('body').insert(0, '# 你好')
    const folder = node('f1', '專案', 'folder')
    node('n2', '規格', 'note', 'f1')
    ;(await reg.acquire('n2')).getText('body').insert(0, '規格內容')
    await reg.flush()

    expect(await host.setMirror(true)).toBe(dir)
    expect(await host.getMirror()).toBe(dir)
    expect(readFileSync(join(dir, '第一篇.md'), 'utf8')).toBe('# 你好')
    expect(readFileSync(join(dir, '專案', '規格.md'), 'utf8')).toBe('規格內容')
    expect(existsSync(join(dir, '.share-doc', 'README.txt'))).toBe(true)

    // 修改內容：只重寫有變的檔案
    ;(await reg.acquire('n1')).getText('body').insert(4, '，世界')
    await reg.flush()
    expect(backend.flushMirror()).toEqual({ written: 1, removed: 0 })
    expect(readFileSync(join(dir, '第一篇.md'), 'utf8')).toBe('# 你好，世界')

    // 改名：舊檔刪掉；資料夾丟進垃圾桶：裡面的檔案和空資料夾都刪掉
    n1.set('title', '改過名')
    folder.set('trashed', true)
    await reg.flush()
    const r = backend.flushMirror()!
    expect(r.removed).toBe(2)
    expect(existsSync(join(dir, '第一篇.md'))).toBe(false)
    expect(readFileSync(join(dir, '改過名.md'), 'utf8')).toBe('# 你好，世界')
    expect(existsSync(join(dir, '專案'))).toBe(false)

    // 關閉後不再寫出，已經寫出的檔案留著
    expect(await host.setMirror(false)).toBeNull()
    ;(await reg.acquire('n1')).getText('body').insert(0, '關閉後')
    await reg.flush()
    expect(backend.flushMirror()).toBeNull()
    expect(readFileSync(join(dir, '改過名.md'), 'utf8')).toBe('# 你好，世界')
    void tree
  })

  it('修改後會自動寫出（不用手動 flush）', async () => {
    const dir = tmp('sd-mirror-auto-')
    const { host, reg, node } = await setup(dir)
    await host.setMirror(true)
    node('n1', '自動')
    ;(await reg.acquire('n1')).getText('body').insert(0, '內容')
    await reg.flush()
    const end = Date.now() + 5000
    while (!existsSync(join(dir, '自動.md')) && Date.now() < end) await new Promise((r) => setTimeout(r, 50))
    expect(readFileSync(join(dir, '自動.md'), 'utf8')).toBe('內容')
  })

  it('不會覆蓋使用者自己的資料夾；使用者放進鏡像的檔案不會被刪', async () => {
    const mine = tmp('sd-mirror-mine-')
    writeFileSync(join(mine, '我的檔案.txt'), '重要')
    const { host, reg, node } = await setup(mine)
    await expect(host.setMirror(true)).rejects.toThrow(/空的資料夾/)
    expect(await host.getMirror()).toBeNull()

    // 之前用過的鏡像資料夾可以再用；裡面使用者自己加的檔案不會被刪
    const dir = tmp('sd-mirror-reuse-')
    const s2 = await setup(dir)
    await s2.host.setMirror(true)
    writeFileSync(join(dir, '外部加的.md'), '外部')
    mkdirSync(join(dir, '外部資料夾'))
    s2.node('n1', '筆記')
    await s2.reg.flush()
    s2.backend.flushMirror()
    expect(existsSync(join(dir, '外部加的.md'))).toBe(true)
    expect(existsSync(join(dir, '外部資料夾'))).toBe(true)
    void reg
    void node
  })
})
