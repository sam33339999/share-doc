// Host API 契約測試：同一套測試跑在每一種 Host 實作上（napi、wasm…），保證行為一致。
import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { DocRegistry } from './doc-registry'
import type { Host } from './host'

export function runHostContract(name: string, makeHost: () => Promise<Host>) {
  describe(`Host 契約：${name}`, () => {
    it('可以建立、列出、改名 workspace', async () => {
      const host = await makeHost()
      const a = await host.createWorkspace('工作區 A')
      const b = await host.createWorkspace('B')
      const list = await host.listWorkspaces()
      expect(list.map((w) => w.id)).toEqual(expect.arrayContaining([a.id, b.id]))
      await host.renameWorkspace(a.id, '改名後')
      const renamed = (await host.listWorkspaces()).find((w) => w.id === a.id)
      expect(renamed?.name).toBe('改名後')
    })

    it('編輯後重新開啟，內容一致', async () => {
      const host = await makeHost()
      const ws = await host.createWorkspace('w')
      await host.openWorkspace(ws.id)
      const reg = new DocRegistry(host)
      const doc = await reg.acquire('note-1')
      doc.getText('body').insert(0, '# 你好\n內容 👋')
      doc.getMap('props').set('tag', '測試')
      await reg.flush()
      reg.release('note-1')

      const reg2 = new DocRegistry(host)
      const again = await reg2.acquire('note-1')
      expect(again.getText('body').toString()).toBe('# 你好\n內容 👋')
      expect(again.getMap('props').get('tag')).toBe('測試')
    })

    it('不同 workspace 的資料互相隔離', async () => {
      const host = await makeHost()
      const a = await host.createWorkspace('a')
      const b = await host.createWorkspace('b')
      await host.openWorkspace(a.id)
      const reg = new DocRegistry(host)
      ;(await reg.acquire('n')).getText('body').insert(0, 'only in a')
      await reg.flush()
      reg.clear()
      await host.openWorkspace(b.id)
      const doc = new Y.Doc()
      Y.applyUpdate(doc, await host.openDoc('n'))
      expect(doc.getText('body').toString()).toBe('')
    })

    it('blob 存取與去重', async () => {
      const host = await makeHost()
      const ws = await host.createWorkspace('w')
      await host.openWorkspace(ws.id)
      const data = new TextEncoder().encode('fake-png')
      const ref = await host.putBlob(data, 'image/png')
      expect(ref.size).toBe(data.length)
      expect((await host.putBlob(data, 'image/png')).id).toBe(ref.id)
      const got = await host.getBlob(ref.id)
      expect(got?.mime).toBe('image/png')
      expect(new TextDecoder().decode(got!.data)).toBe('fake-png')
    })

    it('Database 查詢：篩選、排序、formula（計算在 Rust 端）', async () => {
      const host = await makeHost()
      const ws = await host.createWorkspace('w')
      await host.openWorkspace(ws.id)
      const reg = new DocRegistry(host)
      const doc = await reg.acquire('db-1')
      doc.transact(() => {
        const schema = doc.getMap<Y.Map<unknown>>('schema')
        const prop = (id: string, f: Record<string, unknown>) => {
          const m = new Y.Map<unknown>()
          schema.set(id, m)
          for (const [k, v] of Object.entries(f)) m.set(k, v)
        }
        prop('title', { name: '名稱', type: 'title', order: 'a0' })
        prop('price', { name: '價格', type: 'number', order: 'a1' })
        prop('double', { name: '兩倍', type: 'formula', order: 'a2', formula: 'prop("價格") * 2' })
        const rows = doc.getMap<Y.Map<unknown>>('rows')
        for (const [id, title, price, order] of [['r1', '蘋果', 30, 'a1'], ['r2', '香蕉', 10, 'a2'], ['r3', '芒果', 50, 'a3']] as const) {
          const m = new Y.Map<unknown>()
          rows.set(id, m)
          m.set('_order', order)
          m.set('title', title)
          m.set('price', price)
        }
        const v = new Y.Map<unknown>()
        doc.getMap<Y.Map<unknown>>('views').set('v1', v)
        v.set('name', '表格')
        v.set('type', 'table')
        v.set('filters', [{ prop: 'price', op: 'gte', value: 20 }])
        v.set('sorts', [{ prop: 'price', desc: true }])
      })
      await reg.flush()
      const r = await host.queryView('db-1', 'v1')
      expect(r.rows).toEqual(['r3', 'r1'])
      expect(r.total).toBe(3)
      expect(r.computed.r3?.double?.display).toBe('100')
      expect(await host.checkFormula('db-1', 'prop("價格") +')).toMatchObject({ ok: false })
      expect(await host.checkFormula('db-1', 'prop("價格") + 1')).toEqual({ ok: true })
    })

    it('GIF 時間軸：每一格的時間、跳轉、縮圖（解碼在 Rust 端）', async () => {
      const host = await makeHost()
      const ws = await host.createWorkspace('w')
      await host.openWorkspace(ws.id)
      // 3 格 4×4：紅（50ms）、綠（0ms → 當成 100ms）、藍（200ms）
      const b64 = 'R0lGODlhBAAEAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQEBQAAACwAAAAABAAEAAAICQABCBxIsCCAgAAh+QQEAAAAACwAAAAABAAEAIEA/wAAAAAAAAAAAAAICQABCBxIsCCAgAAh+QQEFAAAACwAAAAABAAEAIEAAP8AAAAAAAAAAAAICQABCBxIsCCAgAA7'
      const data = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
      const ref = await host.putBlob(data, 'image/gif')
      const info = await host.gifInfo(ref.id)
      expect(info).toMatchObject({ width: 4, height: 4, frameCount: 3, delays: [50, 100, 200], starts: [0, 50, 150], duration: 350 })
      const f1 = await host.gifFrame(ref.id, 1)
      expect(f1.length).toBe(4 * 4 * 4)
      expect([...f1.slice(0, 4)]).toEqual([0, 255, 0, 255])
      const thumbs = await host.gifThumbnails(ref.id, 10, 2)
      expect(thumbs.meta.thumbHeight).toBe(2)
      expect(thumbs.data.length).toBe(thumbs.meta.thumbWidth * thumbs.meta.frames.length * 2 * 4)
      await expect(host.gifFrame(ref.id, 3)).rejects.toThrow()
      await expect(host.gifInfo((await host.putBlob(new Uint8Array([1, 2, 3]), 'image/gif')).id)).rejects.toThrow()
    })

    it('全文搜尋：筆記內容、標題，中英文；垃圾桶排除', async () => {
      const host = await makeHost()
      const ws = await host.createWorkspace('w')
      await host.openWorkspace(ws.id)
      const reg = new DocRegistry(host)
      const tree = await reg.acquire('workspace')
      const node = (id: string, title: string, trashed = false) => {
        const m = new Y.Map<unknown>()
        tree.getMap<Y.Map<unknown>>('nodes').set(id, m)
        m.set('kind', 'note')
        m.set('title', title)
        m.set('parent', '')
        m.set('order', 'a0')
        m.set('trashed', trashed)
      }
      node('n1', '週會紀錄')
      node('n2', 'Shopping', true)
      ;(await reg.acquire('n1')).getText('body').insert(0, '討論 CRDT 同步的設計')
      ;(await reg.acquire('n2')).getText('body').insert(0, '同步 milk')
      await reg.flush()
      expect((await host.search('同步')).map((h) => h.id)).toEqual(['n1'])
      expect((await host.search('crdt'))[0]).toMatchObject({ id: 'n1', kind: 'note', title: '週會紀錄' })
      expect(await host.search('milk')).toEqual([])
      // 修改後立刻搜得到
      ;(await reg.acquire('n1')).getText('body').insert(0, '新增 關鍵字ABC ')
      await reg.flush()
      expect((await host.search('關鍵字abc')).map((h) => h.id)).toEqual(['n1'])

      // 反向連結：n2 在垃圾桶裡，不算
      ;(await reg.acquire('n1')).getText('body').insert(0, '參考 [[Shopping]]\n')
      ;(await reg.acquire('n2')).getText('body').insert(0, '[[週會紀錄]]\n')
      await reg.flush()
      expect(await host.backlinks('shopping')).toEqual([{ id: 'n1', kind: 'note', title: '週會紀錄', lines: ['參考 [[Shopping]]'] }])
      expect(await host.backlinks('週會紀錄')).toEqual([])
    })

    it('匯出再匯入成新的 workspace，內容一致', async () => {
      const host = await makeHost()
      const ws = await host.createWorkspace('來源')
      await host.openWorkspace(ws.id)
      const reg = new DocRegistry(host)
      const tree = await reg.acquire('workspace')
      const m = new Y.Map<unknown>()
      tree.getMap<Y.Map<unknown>>('nodes').set('n1', m)
      m.set('kind', 'note')
      m.set('title', '有圖的筆記')
      m.set('parent', '')
      m.set('order', 'a0')
      m.set('trashed', false)
      const img = await host.putBlob(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 9]), 'image/png')
      ;(await reg.acquire('n1')).getText('body').insert(0, `內容 ![](blob:${img.id})`)
      await reg.flush()
      const files = await host.exportFiles()
      const paths = files.map((f) => f.path).sort()
      expect(paths).toEqual(['.share-doc/manifest.json', `assets/${img.id}.png`, '有圖的筆記.md'])
      expect(new TextDecoder().decode(files.find((f) => f.path === '有圖的筆記.md')!.data)).toBe(`內容 ![](assets/${img.id}.png)`)

      const result = await host.importWorkspace({ name: '匯入的', files })
      expect(result?.report).toMatchObject({ notes: 1, blobs: 1 })
      expect((await host.listWorkspaces()).some((w) => w.name === '匯入的')).toBe(true)
      // importWorkspace 會打開新的 workspace
      const again = await host.exportFiles()
      expect(again.map((f) => f.path).sort()).toEqual(paths)
      const d = new Y.Doc()
      Y.applyUpdate(d, await host.openDoc('n1'))
      expect(d.getText('body').toString()).toBe(`內容 ![](blob:${img.id})`)
      expect((await host.getBlob(img.id))?.mime).toBe('image/png')
    })

    it('拒絕不合法的文件 ID', async () => {
      const host = await makeHost()
      const ws = await host.createWorkspace('w')
      await host.openWorkspace(ws.id)
      await expect(host.openDoc('../../etc/passwd')).rejects.toThrow()
    })
  })
}
