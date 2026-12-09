// Host API 契約測試：同一套測試跑在每一種 Host 實作上（napi、wasm…），保證行為一致。
import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { DocRegistry } from './doc-registry'
import type { Host } from './host'
import type { SyncStatus } from './types'
import { otherUsers, Presence } from './presence'

declare module 'vitest' {
  export interface ProvidedContext {
    /** sd-relay 的位址（@share-doc/sync-client 的 globalSetup 啟動）。 */
    relayUrl: string
    /** 假的 GitHub（@share-doc/github-bridge 的 globalSetup 啟動）。 */
    githubApi: string
    githubToken: string
  }
}

/** 在檔案樹加一篇筆記並寫入正文（清理和補齊只看得到從檔案樹走得到的文件）。 */
async function addNote(reg: DocRegistry, id: string, body = '', opts: { trashed?: boolean } = {}) {
  const tree = await reg.acquire('workspace')
  const m = new Y.Map<unknown>()
  tree.getMap<Y.Map<unknown>>('nodes').set(id, m)
  m.set('kind', 'note')
  m.set('title', id)
  m.set('parent', '')
  m.set('order', 'a0')
  m.set('trashed', opts.trashed === true)
  if (body) (await reg.acquire(id)).getText('body').insert(0, body)
  await reg.flush()
}

const DAY = 24 * 60 * 60 * 1000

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

      // 待辦：n2 在垃圾桶裡，不算；打勾後就不列出
      ;(await reg.acquire('n1')).getText('body').insert(0, '- [ ] 寫週報 @小明\n- [x] 做完了\n')
      ;(await reg.acquire('n2')).getText('body').insert(0, '- [ ] 垃圾桶裡的\n')
      await reg.flush()
      expect(await host.openTasks()).toEqual([{ id: 'n1', kind: 'note', title: '週會紀錄', line: '- [ ] 寫週報 @小明', text: '寫週報 @小明' }])
      const body = (await reg.acquire('n1')).getText('body')
      body.delete(3, 1)
      body.insert(3, 'x')
      await reg.flush()
      expect(await host.openTasks()).toEqual([])

      // 複習卡片：有記號的頁面連同正文；垃圾桶裡的（n2）不算，程式碼區塊裡的不算
      expect(await host.cardPages()).toEqual([])
      body.insert(body.length, '首都 :: 台北\n')
      ;(await reg.acquire('n2')).getText('body').insert(0, '垃圾桶 :: 不算\n')
      await reg.flush()
      expect(await host.cardPages()).toEqual([{ id: 'n1', kind: 'note', title: '週會紀錄', body: body.toString() }])
    })

    it('版本歷史：手動存、還原前存、改名、刪除；重新打開後第一次修改先存修改前的樣子', async () => {
      const host = await makeHost()
      const ws = await host.createWorkspace('w')
      const other = await host.createWorkspace('other')
      await host.openWorkspace(ws.id)
      const reg = new DocRegistry(host)
      await addNote(reg, 'n1', '第一版')
      const doc = await reg.acquire('n1')
      expect(await host.listVersions('n1')).toEqual([]) // 第一次寫：之前是空的
      const tick = () => new Promise((r) => setTimeout(r, 5))
      const m = await host.saveVersion('n1', 'manual', '  草稿 ')
      expect(m).toMatchObject({ docId: 'n1', kind: 'manual', name: '草稿', size: 3 })
      expect(await host.saveVersion('n1', 'restore')).toBeNull() // 跟最新的一樣
      expect(await host.saveVersion('workspace', 'manual')).toBeNull() // 不是筆記
      doc.getText('body').insert(3, '，改過')
      await reg.flush()
      await tick()
      const r = await host.saveVersion('n1', 'restore')
      expect(r?.kind).toBe('restore')
      expect((await host.listVersions('n1')).map((v) => v.id)).toEqual([r!.id, m!.id])
      expect(await host.getVersion(m!.id)).toMatchObject({ text: '第一版', name: '草稿' })
      expect(await host.getVersion('nope')).toBeNull()
      await host.renameVersion(r!.id, ' 改過的 ')
      await host.deleteVersion(m!.id)
      expect(await host.listVersions('n1')).toEqual([expect.objectContaining({ id: r!.id, name: '改過的' })])
      await host.renameVersion(r!.id, '')
      expect((await host.listVersions('n1'))[0]?.name).toBeNull()
      doc.getText('body').insert(doc.getText('body').length, '！')
      await reg.flush()

      // 換到別的工作區再回來（= 重新打開 App）：第一次修改前先自動存一個版本
      reg.clear()
      await host.openWorkspace(other.id)
      await host.openWorkspace(ws.id)
      const reg2 = new DocRegistry(host)
      ;(await reg2.acquire('n1')).getText('body').insert(0, '新的一段：')
      await reg2.flush()
      const list = await host.listVersions('n1')
      expect(list.map((v) => v.kind)).toEqual(['auto', 'restore'])
      expect(list[1]!.name).toBeNull()
      expect((await host.getVersion(list[0]!.id))?.text).toBe('第一版，改過！')
      // 只改屬性不算
      ;(await reg2.acquire('n1')).getMap('props').set('tag', 'x')
      await reg2.flush()
      expect(await host.listVersions('n1')).toHaveLength(2)
    })

    it('舊版本用到的圖片不會被清掉', async () => {
      const host = await makeHost()
      const ws = await host.createWorkspace('w')
      await host.openWorkspace(ws.id)
      const reg = new DocRegistry(host)
      const img = await host.putBlob(new Uint8Array([1, 2, 3, 9]), 'image/png')
      await addNote(reg, 'n1', `![](blob:${img.id})`)
      expect(await host.saveVersion('n1', 'manual')).not.toBeNull()
      const body = (await reg.acquire('n1')).getText('body')
      body.delete(0, body.length)
      await reg.flush()
      const now = Date.now()
      await host.collectUnusedBlobs({ now, graceMs: DAY })
      const report = await host.collectUnusedBlobs({ now: now + 2 * DAY, graceMs: DAY })
      expect(report.deleted).toEqual([])
      expect(await host.getBlob(img.id)).not.toBeNull()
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

    it('留言跟著匯出、匯入：位置在新的 workspace 裡還是對的（Yjs 寫的相對位置 ↔ Rust）', async () => {
      const host = await makeHost()
      const ws = await host.createWorkspace('有留言')
      await host.openWorkspace(ws.id)
      const reg = new DocRegistry(host)
      const tree = await reg.acquire('workspace')
      const m = new Y.Map<unknown>()
      tree.getMap<Y.Map<unknown>>('nodes').set('n1', m)
      m.set('kind', 'note')
      m.set('title', '討論')
      m.set('parent', '')
      m.set('order', 'a0')
      m.set('trashed', false)
      const doc = await reg.acquire('n1')
      const body = doc.getText('body')
      body.insert(0, '開頭 😀 預算要再確認 結尾')
      // 跟 packages/model/src/comments.ts 的格式一樣
      const thread = (id: string, from: number, to: number, resolved: unknown) => {
        const t = new Y.Map<unknown>()
        doc.getMap('comments').set(id, t)
        t.set('quote', body.toString().slice(from, to))
        t.set('start', Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(body, from, 0)))
        t.set('end', Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(body, to, -1)))
        t.set('created', 1764720000000)
        t.set('resolved', resolved)
        const msgs = new Y.Array<unknown>()
        msgs.push([{ id: `${id}-m`, author: { id: 'acc1', name: '小明' }, text: `@小華 看一下 ${id}`, at: 1764720000000 }])
        t.set('messages', msgs)
      }
      const from = body.toString().indexOf('預算')
      thread('t1', from, from + 2, null)
      thread('t2', 0, 2, { by: { id: 'acc2', name: '小華' }, at: 1764720001000 })
      thread('gone', 3, 5, null)
      body.delete(3, 2) // 「😀」整段刪掉（UTF-16 是兩個單位）
      body.insert(0, '新的一行\n') // 留言位置要跟著移動
      await reg.flush()

      const files = await host.exportFiles()
      const file = files.find((f) => f.path === '.share-doc/comments/n1.json')
      expect(file).toBeDefined()
      const exported = JSON.parse(new TextDecoder().decode(file!.data))
      expect(exported.page).toBe('討論.md')
      const text = body.toString()
      expect(exported.threads.map((t: { id: string; from: number | null; to: number | null }) => [t.id, t.from, t.to])).toEqual([
        ['t2', 5, 7],
        ['t1', text.indexOf('預算'), text.indexOf('預算') + 2],
        ['gone', null, null],
      ])

      await host.importWorkspace({ name: '匯入的', files })
      const d = new Y.Doc()
      Y.applyUpdate(d, await host.openDoc('n1'))
      const imported = d.getMap<Y.Map<unknown>>('comments')
      const range = (id: string) =>
        (['start', 'end'] as const).map(
          (k) => Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(imported.get(id)!.get(k) as Uint8Array), d)?.index,
        )
      expect(d.getText('body').toString()).toBe(text)
      expect(range('t1')).toEqual([text.indexOf('預算'), text.indexOf('預算') + 2])
      expect(range('gone')).toEqual([0, 0])
      expect(imported.get('t2')!.get('resolved')).toEqual({ by: { id: 'acc2', name: '小華' }, at: 1764720001000 })
      expect((imported.get('t1')!.get('messages') as Y.Array<unknown>).toArray()).toEqual([
        { id: 't1-m', author: { id: 'acc1', name: '小明' }, text: '@小華 看一下 t1', at: 1764720000000 },
      ])
      // 在新的文件裡繼續打字，位置還是跟著移動（相對位置指向新文件裡的項目）
      d.getText('body').insert(0, 'XX')
      expect(range('t1')).toEqual([text.indexOf('預算') + 2, text.indexOf('預算') + 4])
    })

    it('清掉沒人用的 blob：垃圾桶裡的還算有人用；連續超過寬限期沒人用才刪', async () => {
      const host = await makeHost()
      const ws = await host.createWorkspace('w')
      await host.openWorkspace(ws.id)
      const reg = new DocRegistry(host)
      const used = await host.putBlob(new Uint8Array([1]), 'image/png')
      const trashed = await host.putBlob(new Uint8Array([2]), 'image/png')
      const file = await host.putBlob(new Uint8Array([3]), 'application/pdf')
      const unused = await host.putBlob(new Uint8Array([4, 4, 4]), 'image/png')
      // 還沒有檔案樹（例如剛加入、資料還沒下載完）：分不出哪些沒人用，什麼都不做
      expect(await host.collectUnusedBlobs({ now: 100 * DAY, graceMs: 0 })).toEqual({ used: 0, pending: 0, deleted: [], freed: 0 })

      await addNote(reg, 'n1', `圖 ![](blob:${used.id})`)
      await addNote(reg, 'n2', `垃圾桶裡的 ![](blob:${trashed.id})`, { trashed: true })
      // 資料庫的 file 欄位
      const tree = await reg.acquire('workspace')
      const dbNode = new Y.Map<unknown>()
      tree.getMap<Y.Map<unknown>>('nodes').set('db1', dbNode)
      dbNode.set('kind', 'database')
      dbNode.set('title', 'db')
      dbNode.set('parent', '')
      dbNode.set('order', 'a1')
      const row = new Y.Map<unknown>()
      ;(await reg.acquire('db1')).getMap<Y.Map<unknown>>('rows').set('r1', row)
      row.set('p_file', [{ id: file.id, name: 'a.pdf', mime: 'application/pdf', size: 1 }])
      await reg.flush()

      expect(await host.collectUnusedBlobs({ now: 0, graceMs: 30 * DAY })).toEqual({ used: 3, pending: 1, deleted: [], freed: 0 })
      expect(await host.getBlob(unused.id)).not.toBeNull()
      expect(await host.collectUnusedBlobs({ now: 29 * DAY, graceMs: 30 * DAY })).toEqual({ used: 3, pending: 1, deleted: [], freed: 0 })
      expect(await host.collectUnusedBlobs({ now: 30 * DAY, graceMs: 30 * DAY })).toEqual({ used: 3, pending: 0, deleted: [unused.id], freed: 3 })
      expect(await host.getBlob(unused.id)).toBeNull()
      for (const b of [used, trashed, file]) expect(await host.getBlob(b.id)).not.toBeNull()

      // 刪掉引用後重新計時；中間又用到就不算
      ;(await reg.acquire('n1')).getText('body').delete(0, 999)
      await reg.flush()
      expect((await host.collectUnusedBlobs({ now: 40 * DAY, graceMs: 30 * DAY })).pending).toBe(1)
      ;(await reg.acquire('n1')).getText('body').insert(0, `![](blob:${used.id})`)
      await reg.flush()
      expect(await host.collectUnusedBlobs({ now: 80 * DAY, graceMs: 30 * DAY })).toMatchObject({ used: 3, pending: 0, deleted: [] })
    })

    it('拒絕不合法的文件 ID', async () => {
      const host = await makeHost()
      const ws = await host.createWorkspace('w')
      await host.openWorkspace(ws.id)
      await expect(host.openDoc('../../etc/passwd')).rejects.toThrow()
    })
  })
}

/** 等到 cond() 成立（同步是非同步的）。 */
async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 8000) {
  const end = Date.now() + ms
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`等不到：${what}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

/**
 * 同步的契約測試：兩個 Host（等同兩台裝置）透過真的 Relay 同步。
 * relayUrl 由 vitest globalSetup 啟動的 sd-relay 提供（@share-doc/sync-client/global-setup）。
 */
export function runSyncContract(name: string, makeHost: () => Promise<Host>, relayUrl: () => string) {
  describe(`同步契約：${name}`, () => {
    interface Account {
      email: string
      password: string
    }
    let seq = 0
    /** 一台裝置：自己的工作區，登入 relay（沒給帳號就註冊新的；login: false 就不登入）。 */
    async function device(opts: { room?: string; account?: Account; login?: boolean } = {}) {
      const host = await makeHost()
      const ws = await host.createWorkspace('裝置')
      await host.openWorkspace(ws.id)
      const statuses: SyncStatus[] = []
      host.onSyncStatus((s) => statuses.push(s))
      await until(() => statuses.length > 0, '初始的同步狀態')
      const account = opts.account ?? { email: `c${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 7)}@example.com`, password: 'password1' }
      if (opts.login !== false) {
        const r = opts.account
          ? await host.relayLogin(relayUrl(), account.email, account.password)
          : await host.relayRegister(relayUrl(), { ...account, name: `裝置 ${seq}` })
        expect(r.ok, r.ok ? '' : r.message).toBe(true)
      }
      const reg = new DocRegistry(host)
      const connect = () => host.setSyncConfig({ url: relayUrl(), room: opts.room ?? ws.id })
      return {
        host, ws, reg, account, statuses,
        states: { at: (i: number) => statuses.at(i)?.state, list: () => statuses.map((s) => s.state) },
        connect,
        online: () => until(() => statuses.at(-1)?.state === 'online', `${name} 連上 relay`),
      }
    }
    const text = async (reg: DocRegistry, id: string) => (await reg.acquire(id)).getText('body').toString()

    it('兩台裝置即時同步；離線的修改在重新連線後補齊', async () => {
      const a = await device()
      expect(a.states.list()).toEqual(['off'])
      ;(await a.reg.acquire('n1')).getText('body').insert(0, 'A 連線前寫的。')
      await a.reg.flush()
      await a.connect()
      await a.online()
      expect(await a.host.getSyncConfig()).toEqual({ url: relayUrl(), room: a.ws.id })
      expect((await a.host.listWorkspaces()).find((w) => w.id === a.ws.id)?.sync?.room).toBe(a.ws.id)

      // B 加入同一個 room：拿到 A 的內容（已經打開的文件也會收到）
      const b = await device({ room: a.ws.id, account: a.account })
      const bDoc = await b.reg.acquire('n1')
      await b.connect()
      await b.online()
      await until(() => bDoc.getText('body').toString() === 'A 連線前寫的。', 'B 收到 A 的內容')

      // 即時：B 改 → A 收到；A 改 → B 收到
      bDoc.getText('body').insert(0, '[B]')
      await until(async () => (await text(a.reg, 'n1')) === '[B]A 連線前寫的。', 'A 收到 B 的修改')
      ;(await a.reg.acquire('n2')).getText('body').insert(0, 'A 的新筆記')
      await until(async () => (await text(b.reg, 'n2')) === 'A 的新筆記', 'B 收到 A 的新筆記')

      // B 離線時兩邊都改，重新連線後一致
      await b.host.setSyncConfig(null)
      expect(b.states.at(-1)).toBe('off')
      expect(await b.host.getSyncConfig()).toBeNull()
      bDoc.getText('body').insert(bDoc.getText('body').length, '（B 離線）')
      await b.reg.flush()
      ;(await a.reg.acquire('n1')).getText('body').insert(0, '（A 線上）')
      await a.reg.flush()
      await b.connect()
      await b.online()
      const both = (s: string) => s.includes('（B 離線）') && s.includes('（A 線上）')
      await until(async () => both(await text(a.reg, 'n1')) && both(await text(b.reg, 'n1')), '離線修改合併')
      expect(await text(a.reg, 'n1')).toBe(await text(b.reg, 'n1'))
      await a.host.setSyncConfig(null)
      await b.host.setSyncConfig(null)
    })

    it('圖片：連線中貼的立刻上傳；離線時貼的重新連線後補傳；別人的圖片會下載到本地（離線也看得到）', async () => {
      const png = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, n, n, n])
      const a = await device()
      await addNote(a.reg, 'n1') // 補齊只下載檔案樹裡的文件用得到的
      await a.connect()
      await a.online()
      const img1 = await a.host.putBlob(png(1), 'image/png') // 連線中：立刻上傳

      const b = await device({ room: a.ws.id, account: a.account })
      // B 還沒連線時自己貼了一張
      const img2 = await b.host.putBlob(png(2), 'image/png')
      expect(await b.host.getBlob(img1.id)).toBeNull()
      await b.connect()
      await b.online()
      // B 打開筆記時按需下載 A 的圖片
      expect((await b.host.getBlob(img1.id))?.data).toEqual(png(1))
      // B 離線時貼的，連上後補傳給 Relay，A 拿得到
      await until(async () => (await a.host.getBlob(img2.id)) !== null, 'A 拿到 B 離線時貼的圖片')
      expect((await a.host.getBlob(img2.id))?.mime).toBe('image/png')

      // A 再貼一張：B 收到修改後會自動補齊，下載到本地；之後 B 離線也看得到
      const img3 = await a.host.putBlob(png(3), 'image/png')
      ;(await a.reg.acquire('n1')).getText('body').insert(0, `![](blob:${img3.id})`)
      await a.reg.flush()
      await until(async () => (await text(b.reg, 'n1')).includes(img3.id), 'B 收到含圖片的修改')
      await new Promise((r) => setTimeout(r, 2500)) // scheduleReconcile 的延遲
      await b.host.setSyncConfig(null)
      expect((await b.host.getBlob(img3.id))?.data).toEqual(png(3))
      await a.host.setSyncConfig(null)
    })

    it('游標和在線狀態：同一篇文件的人透過 Relay 看到彼此，關掉文件後消失；別篇的人不會出現', async () => {
      const a = await device()
      await a.connect()
      await a.online()
      const b = await device({ room: a.ws.id, account: a.account })
      await b.connect()
      await b.online()
      const pa = new Presence(a.host)
      const pb = new Presence(b.host)
      pa.setUser({ name: '甲', color: '#e11d48', colorLight: '#e11d4833' })
      pb.setUser({ name: '乙', color: '#2563eb', colorLight: '#2563eb33' })
      const names = (aw: ReturnType<Presence['acquire']>) => otherUsers(aw).map((u) => u.user.name).join(',')

      const docA = await a.reg.acquire('n1')
      const awA = pa.acquire('n1', docA)
      const docB = await b.reg.acquire('n1')
      const awB = pb.acquire('n1', docB)
      await until(() => names(awA) === '乙' && names(awB) === '甲', '互相看到對方')

      // 游標（相對位置）傳過去
      docA.getText('body').insert(0, 'hello')
      await a.reg.flush()
      await until(() => docB.getText('body').toString() === 'hello', 'B 收到內容')
      const pos = Y.createRelativePositionFromTypeIndex(docA.getText('body'), 2)
      awA.setLocalStateField('cursor', { anchor: pos, head: pos })
      const headIn = () => {
        const c = (awB.getStates().get(awA.clientID) as { cursor?: { head: unknown } } | undefined)?.cursor
        return c ? Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(c.head), docB)?.index : undefined
      }
      await until(() => headIn() === 2, 'B 看到 A 的游標')

      // 別篇
      const awOther = pb.acquire('n2', await b.reg.acquire('n2'))
      await new Promise((r) => setTimeout(r, 300))
      expect(names(awOther)).toBe('')

      // 關掉文件 → 對方那邊消失
      pb.release('n1', docB)
      await until(() => names(awA) === '', 'B 離開後 A 那邊消失')
      pa.dispose()
      pb.dispose()
      await a.host.setSyncConfig(null)
      await b.host.setSyncConfig(null)
    })

    it('檔案的同步狀態：沒開同步是 local；離線時加的是 pending，連上後補傳變成 synced；別人的是 remote，下載後 synced', async () => {
      const a = await device()
      const f1 = await a.host.putBlob(new Uint8Array([1, 2, 3]), 'application/pdf')
      await addNote(a.reg, 'n1', `[a.pdf](blob:${f1.id})`) // 補齊只下載檔案樹裡的文件用得到的
      expect(await a.host.blobStatus([f1.id, 'f'.repeat(64)])).toEqual({ [f1.id]: 'local', ['f'.repeat(64)]: 'missing' })
      await a.connect()
      await a.online()
      await until(async () => (await a.host.blobStatus([f1.id]))[f1.id] === 'synced', 'A 連上後補傳')

      const b = await device({ room: a.ws.id, account: a.account })
      const f2 = await b.host.putBlob(new Uint8Array([4, 5]), 'application/zip')
      await b.connect()
      await b.online()
      // 補齊會把 A 的下載下來、把 B 的傳上去
      await until(async () => {
        const s = await b.host.blobStatus([f1.id, f2.id])
        return s[f1.id] === 'synced' && s[f2.id] === 'synced'
      }, 'B 補齊完成')
      await a.host.setSyncConfig(null)
      await b.host.setSyncConfig(null)
    })

    it('本機清掉的 blob 不會在補齊時又被下載回來；分段上傳的大檔案別人拿得到', async () => {
      const a = await device()
      const big = Uint8Array.from({ length: 5 * 1024 * 1024 + 7 }, (_, i) => (i * 7) % 256) // 超過 4MB：分段上傳
      const img = await a.host.putBlob(new Uint8Array([9, 9, 9]), 'image/png')
      const file = await a.host.putBlob(big, 'video/mp4')
      await addNote(a.reg, 'n1', `![](blob:${img.id}) [v](blob:${file.id})`)
      await a.connect()
      await a.online()
      await until(async () => {
        const s = await a.host.blobStatus([img.id, file.id])
        return s[img.id] === 'synced' && s[file.id] === 'synced'
      }, 'A 上傳完（大檔案分段）', 20_000)

      const b = await device({ room: a.ws.id, account: a.account })
      await b.connect()
      await b.online()
      await until(async () => (await b.host.blobStatus([file.id]))[file.id] === 'synced', 'B 下載大檔案', 20_000)
      expect((await b.host.getBlob(file.id))?.data).toEqual(big)
      await b.host.setSyncConfig(null)

      // A 刪掉圖片，寬限期過了在本機清掉；重新連線補齊時不會再下載回來（Relay 上的由 Relay 自己清）
      const body = (await a.reg.acquire('n1')).getText('body')
      body.delete(0, body.length)
      await a.reg.flush()
      await a.host.setSyncConfig(null)
      await a.host.collectUnusedBlobs({ now: 0, graceMs: DAY })
      expect((await a.host.collectUnusedBlobs({ now: DAY, graceMs: DAY })).deleted.sort()).toEqual([img.id, file.id].sort())
      await a.connect()
      await a.online()
      await until(async () => (await a.host.blobStatus([img.id]))[img.id] === 'remote', 'A 補齊時看到 Relay 上還有')
      await new Promise((r) => setTimeout(r, 500))
      expect((await a.host.blobStatus([img.id, file.id]))).toEqual({ [img.id]: 'remote', [file.id]: 'remote' })
      await a.host.setSyncConfig(null)
    })

    it('帳號：沒登入就不能同步；註冊後自動連上（成為 owner）；登出後停止同步', async () => {
      const a = await device({ login: false })
      expect(await a.host.relayAccount(relayUrl())).toBeNull()
      await a.connect()
      await until(() => a.statuses.at(-1)?.state === 'error', '沒登入：同步停在錯誤')
      expect(a.statuses.at(-1)?.code).toBe('auth')

      const bad = await a.host.relayLogin(relayUrl(), 'nobody@example.com', 'password1')
      expect(bad).toMatchObject({ ok: false, code: 'bad-credentials' })
      const r = await a.host.relayRegister(relayUrl(), { email: a.account.email, password: a.account.password, name: '甲' })
      expect(r.ok && r.data.name).toBe('甲')
      // 登入後自動用新的 token 重新連線；第一個連進 room 的人是 owner
      await until(() => a.statuses.at(-1)?.state === 'online' && a.statuses.at(-1)?.role === 'owner', '登入後連上，角色是 owner')
      expect((await a.host.relayAccount(relayUrl()))?.email).toBe(a.account.email)
      const rooms = await a.host.relayCall<{ id: string; role: string }[]>(relayUrl(), 'GET', '/api/rooms')
      expect(rooms.ok && rooms.data.map((x) => [x.id, x.role])).toEqual([[a.ws.id, 'owner']])

      await a.host.relayLogout(relayUrl())
      expect(await a.host.relayAccount(relayUrl())).toBeNull()
      await until(() => a.statuses.at(-1)?.code === 'auth', '登出後停止同步')
      await a.host.setSyncConfig(null)
    })

    it('權限：用邀請碼註冊加入成 viewer，修改不會送到別人那裡；不是成員進不來', async () => {
      const a = await device()
      ;(await a.reg.acquire('n1')).getText('body').insert(0, '原文')
      await a.reg.flush()
      await a.connect()
      await a.online()
      const invite = await a.host.relayCall<{ code: string }>(relayUrl(), 'POST', `/api/rooms/${a.ws.id}/invites`, { role: 'viewer' })
      expect(invite.ok).toBe(true)

      // 不是成員：forbidden
      const stranger = await device({ room: a.ws.id })
      await stranger.connect()
      await until(() => stranger.statuses.at(-1)?.code === 'forbidden', '不是成員')
      await stranger.host.setSyncConfig(null)

      // 用邀請碼註冊：直接加入成 viewer
      const b = await device({ room: a.ws.id, login: false })
      const reg = await b.host.relayRegister(relayUrl(), { email: b.account.email, password: b.account.password, name: '乙', invite: invite.ok ? invite.data.code : '' })
      expect(reg.ok).toBe(true)
      await b.connect()
      await until(() => b.statuses.at(-1)?.state === 'online' && b.statuses.at(-1)?.role === 'viewer', 'B 是 viewer')
      await until(async () => (await text(b.reg, 'n1')) === '原文', 'viewer 讀得到')
      ;(await b.reg.acquire('n1')).getText('body').insert(0, '偷改')
      await b.reg.flush()
      await new Promise((r) => setTimeout(r, 500))
      expect(await text(a.reg, 'n1')).toBe('原文')
      await a.host.setSyncConfig(null)
      await b.host.setSyncConfig(null)
    })

    it('單篇分享：訪客只收到分享的那一頁，狀態是 guest；收回後停止同步', async () => {
      const a = await device()
      const tree = await a.reg.acquire('workspace')
      for (const [id, title] of [['n1', '分享的'], ['n2', '不分享的']] as const) {
        const m = new Y.Map<unknown>()
        tree.getMap('nodes').set(id, m)
        m.set('kind', 'note')
        m.set('title', title)
        m.set('parent', '')
        m.set('order', id === 'n1' ? 'a0' : 'a1')
        m.set('trashed', false)
        ;(await a.reg.acquire(id)).getText('body').insert(0, `${title}的內容`)
      }
      await a.reg.flush()
      await a.connect()
      await a.online()

      const b = await device({ room: a.ws.id })
      const share = await a.host.relayCall(relayUrl(), 'POST', `/api/rooms/${a.ws.id}/docs/n1/share`, { email: b.account.email, role: 'viewer' })
      expect(share.ok).toBe(true)
      await b.connect()
      await until(() => b.statuses.at(-1)?.state === 'online' && b.statuses.at(-1)?.guest === true, 'B 是訪客')
      expect(b.statuses.at(-1)?.docs).toEqual({ n1: 'viewer' })
      await until(async () => (await text(b.reg, 'n1')) === '分享的的內容', 'B 收到分享的那一頁')
      await new Promise((r) => setTimeout(r, 300))
      expect(await text(b.reg, 'n2')).toBe('')
      expect((await b.reg.acquire('workspace')).getMap('nodes').size).toBe(0)
      const nodes = await b.host.relayCall<{ id: string; title: string }[]>(relayUrl(), 'GET', `/api/rooms/${a.ws.id}/shared`)
      expect(nodes.ok && nodes.data.map((n) => [n.id, n.title])).toEqual([['n1', '分享的']])

      const shares = await a.host.relayCall<{ users: { userId: string }[] }>(relayUrl(), 'GET', `/api/rooms/${a.ws.id}/docs/n1/share`)
      const uid = shares.ok ? shares.data.users[0]!.userId : ''
      await a.host.relayCall(relayUrl(), 'DELETE', `/api/rooms/${a.ws.id}/docs/n1/share/${uid}`)
      await until(() => b.statuses.at(-1)?.code === 'forbidden', '收回後停止同步')
      await a.host.setSyncConfig(null)
      await b.host.setSyncConfig(null)
    })

    it('端對端加密：設定金鑰、轉換、兩台裝置只透過密文同步（含圖片）；沒有金鑰的成員等別人補包；新裝置用恢復碼還原', async () => {
      const url = relayUrl()
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 7, 7, 7])
      const a = await device()
      await addNote(a.reg, 'n1', '轉換前的內容')
      await a.connect()
      await a.online()
      const img = await a.host.putBlob(png, 'image/png')
      ;(await a.reg.acquire('n1')).getText('body').insert(0, `![](blob:${img.id})`)
      await a.reg.flush()
      const invite = await a.host.relayCall<{ code: string }>(url, 'POST', `/api/rooms/${a.ws.id}/invites`, { role: 'editor' })
      const b = await device({ room: a.ws.id, login: false })
      expect((await b.host.relayRegister(url, { email: b.account.email, password: b.account.password, name: '乙', invite: invite.ok ? invite.data.code : '' })).ok).toBe(true)

      // 還沒設定金鑰：不能轉換
      expect(await a.host.e2eeStatus(url)).toEqual({ ok: true, data: { configured: false, unlocked: false } })
      expect((await a.host.e2eeEnable()).ok).toBe(false)
      const setup = await a.host.e2eeSetup(url)
      expect(setup.ok && setup.data.recoveryCode.split(' ').length).toBe(24)
      const status = await a.host.e2eeStatus(url)
      expect(status.ok && status.data.unlocked).toBe(true)
      await a.online()
      const enabled = await a.host.e2eeEnable()
      expect(enabled.ok, enabled.ok ? '' : enabled.message).toBe(true)
      await until(() => a.statuses.at(-1)?.state === 'online' && a.statuses.at(-1)?.e2ee === 1, 'A 用 E2EE 重新連上', 15000)
      expect(await text(a.reg, 'n1')).toContain('轉換前的內容')

      // B：這台裝置沒有金鑰 → 設定好之後，A 還沒把工作區金鑰包給他 → A 重連時補包 → B 連上
      await b.connect()
      await until(() => b.statuses.at(-1)?.code === 'e2ee-locked', 'B 要先設定金鑰')
      expect((await b.host.e2eeSetup(url)).ok).toBe(true)
      await until(() => b.statuses.at(-1)?.code === 'e2ee-no-key', 'B 等別人補包')
      await a.host.setSyncConfig(null)
      await a.connect()
      await until(() => a.statuses.at(-1)?.e2ee === 1 && a.statuses.at(-1)?.state === 'online', 'A 重新連上')
      await new Promise((r) => setTimeout(r, 500)) // 連上之後在背景補包
      await b.host.setSyncConfig(null)
      await b.connect()
      await until(() => b.statuses.at(-1)?.state === 'online' && b.statuses.at(-1)?.e2ee === 1, 'B 拿到金鑰、連上', 15000)
      await until(async () => (await text(b.reg, 'n1')).includes('轉換前的內容'), 'B 收到轉換前的內容')

      // 即時同步、圖片（Relay 上是密文，ID 也不一樣）
      ;(await b.reg.acquire('n1')).getText('body').insert(0, '[B]')
      await until(async () => (await text(a.reg, 'n1')).startsWith('[B]'), 'A 收到 B 的修改')
      expect((await b.host.getBlob(img.id))?.data).toEqual(png)
      const listed = await a.host.relayCall<string[]>(url, 'GET', `/api/rooms/${a.ws.id}/e2ee`)
      expect(listed.ok).toBe(true)

      // C：A 的新裝置，用恢復碼還原
      const c = await device({ room: a.ws.id, account: a.account })
      await c.connect()
      await until(() => c.statuses.at(-1)?.code === 'e2ee-locked', 'C 要先還原金鑰')
      const wrong = await c.host.e2eeRestore(url, 'abandon '.repeat(23) + 'art')
      expect(wrong.ok).toBe(false)
      const restored = await c.host.e2eeRestore(url, setup.ok ? setup.data.recoveryCode.toUpperCase() : '')
      expect(restored.ok, restored.ok ? '' : restored.message).toBe(true)
      await until(() => c.statuses.at(-1)?.state === 'online' && c.statuses.at(-1)?.e2ee === 1, 'C 連上', 15000)
      await until(async () => (await text(c.reg, 'n1')).startsWith('[B]'), 'C 收到內容')

      // 移除 B：擁有者的 App 換一代金鑰（B 拿不到），大家用新的金鑰重連；換之前的內容還讀得到
      const members = await a.host.relayCall<{ userId: string; email: string }[]>(url, 'GET', `/api/rooms/${a.ws.id}/members`)
      const bId = members.ok ? members.data.find((m) => m.email === b.account.email)?.userId : undefined
      expect((await a.host.relayCall(url, 'DELETE', `/api/rooms/${a.ws.id}/members/${bId}`)).ok).toBe(true)
      await until(() => b.statuses.at(-1)?.code === 'forbidden', 'B 被移除後停止同步')
      await a.host.setSyncConfig(null)
      await a.connect()
      await until(() => a.statuses.at(-1)?.e2ee === 2 && a.statuses.at(-1)?.state === 'online', 'A 換成第 2 代金鑰', 15000)
      await until(() => c.statuses.at(-1)?.e2ee === 2 && c.statuses.at(-1)?.state === 'online', 'C 也用第 2 代重連', 15000)
      ;(await c.reg.acquire('n1')).getText('body').insert(0, '[第二代]')
      await until(async () => (await text(a.reg, 'n1')).startsWith('[第二代][B]'), 'A 收到 C 用新金鑰送的修改')
      const keys = await a.host.relayCall<{ generation: number; rotate: boolean }>(url, 'GET', `/api/rooms/${a.ws.id}/e2ee`)
      expect(keys.ok && [keys.data.generation, keys.data.rotate]).toEqual([2, false])
      for (const d of [a, b, c]) await d.host.setSyncConfig(null)
    }, 60_000)

    it('端對端加密的單篇分享：訪客只拿到分享那一頁的金鑰（含圖片），看得到標題、可以編輯；沒分享的收不到', async () => {
      const url = relayUrl()
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 9, 9])
      const a = await device()
      await addNote(a.reg, 'n1', '分享給訪客的')
      await addNote(a.reg, 'n2', '不分享的')
      await a.connect()
      await a.online()
      const img = await a.host.putBlob(png, 'image/png')
      ;(await a.reg.acquire('n1')).getText('body').insert(0, `![](blob:${img.id})`)
      await a.reg.flush()
      expect((await a.host.e2eeSetup(url)).ok).toBe(true)
      await a.online()
      expect((await a.host.e2eeEnable()).ok).toBe(true)
      await until(() => a.statuses.at(-1)?.state === 'online' && a.statuses.at(-1)?.e2ee === 1, 'A 用 E2EE 連上', 15000)

      // 訪客 G：自己的帳號、設定好金鑰；A 分享 n1（可以編輯）
      const g = await device({ room: a.ws.id })
      expect((await g.host.e2eeSetup(url)).ok).toBe(true)
      const share = await a.host.relayCall(url, 'POST', `/api/rooms/${a.ws.id}/docs/n1/share`, { email: g.account.email, role: 'editor' })
      expect(share.ok, share.ok ? '' : share.message).toBe(true)
      // A 的 App 檢查時（連上時、之後定期）上傳權限索引、把 n1 和圖片的金鑰包給 G
      await a.host.setSyncConfig(null)
      await a.connect()
      await until(async () => {
        const r = await a.host.relayCall<{ has: string[] }[]>(url, 'GET', `/api/rooms/${a.ws.id}/e2ee/guests`)
        return r.ok && r.data[0]?.has.some((i) => i.endsWith(':doc:n1')) === true && r.data[0].has.some((i) => i.includes(':blob:'))
      }, 'A 把金鑰包給 G', 15000)

      await g.connect()
      await until(() => g.statuses.at(-1)?.state === 'online' && g.statuses.at(-1)?.guest === true && g.statuses.at(-1)?.e2ee === 1, 'G 以訪客連上', 15000)
      await until(async () => (await text(g.reg, 'n1')).includes('分享給訪客的'), 'G 收到 n1')
      expect(await text(g.reg, 'n2')).toBe('')
      const nodes = await g.host.relaySharedNodes()
      expect(nodes.ok && nodes.data.map((n) => [n.id, n.title])).toEqual([['n1', 'n1']])
      expect((await g.host.getBlob(img.id))?.data).toEqual(png)
      ;(await g.reg.acquire('n1')).getText('body').insert(0, '[G]')
      await until(async () => (await text(a.reg, 'n1')).startsWith('[G]'), 'A 收到 G 的修改')

      // G 貼上圖片：用隨機金鑰加密、金鑰放進收件匣；A 的 App 檢查時改用工作區金鑰重新存，也包給 G
      const gpng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 4, 2])
      const gimg = await g.host.putBlob(gpng, 'image/png')
      ;(await g.reg.acquire('n1')).getText('body').insert(0, `![](blob:${gimg.id})`)
      await until(async () => (await text(a.reg, 'n1')).includes(gimg.id), 'A 收到含圖片的修改')
      await until(async () => {
        const r = await a.host.relayCall<unknown[]>(url, 'GET', `/api/rooms/${a.ws.id}/e2ee/inbox`)
        return r.ok && r.data.length === 1
      }, 'G 的圖片在收件匣')
      await a.host.setSyncConfig(null)
      await a.connect() // 連上時檢查收件匣（平常是定期）
      await until(async () => (await a.host.getBlob(gimg.id))?.data.join() === gpng.join(), 'A 拿到 G 上傳的圖片', 15000)
      await until(async () => {
        const r = await a.host.relayCall<unknown[]>(url, 'GET', `/api/rooms/${a.ws.id}/e2ee/inbox`)
        return r.ok && r.data.length === 0
      }, '收件匣清空')
      await until(async () => {
        const r = await a.host.relayCall<{ has: string[] }[]>(url, 'GET', `/api/rooms/${a.ws.id}/e2ee/guests`)
        return r.ok && r.data[0]!.has.some((i) => i.endsWith(`:blob:${gimg.id}`))
      }, 'G 的圖片金鑰包給 G', 15000)
      for (const d of [a, g]) await d.host.setSyncConfig(null)
    }, 60_000)

    it('端對端加密：新裝置不用恢復碼，由已經解鎖的裝置核准（兩邊的驗證碼一樣）；拒絕的拿不到', async () => {
      const url = relayUrl()
      const a = await device()
      await addNote(a.reg, 'n1', '要給新裝置的內容')
      await a.connect()
      await a.online()
      expect((await a.host.e2eeSetup(url)).ok).toBe(true)
      await a.online()
      expect((await a.host.e2eeEnable()).ok).toBe(true)
      await until(() => a.statuses.at(-1)?.e2ee === 1 && a.statuses.at(-1)?.state === 'online', 'A 用 E2EE 連上', 15000)

      const c = await device({ room: a.ws.id, account: a.account })
      await c.connect()
      await until(() => c.statuses.at(-1)?.code === 'e2ee-locked', 'C 沒有金鑰')
      // 先拒絕一次
      const first = await c.host.e2eeRequestDevice(url)
      if (!first.ok) throw new Error(first.message)
      const seen = await a.host.e2eeDeviceRequests(url)
      expect(seen.ok && seen.data.map((r) => r.code)).toEqual([first.data.code])
      expect((await a.host.e2eeRejectDevice(url, first.data.id)).ok).toBe(true)
      expect((await c.host.e2eeCheckDevice(url, first.data.id)).ok).toBe(false)

      // 再要求一次，核准
      const req = await c.host.e2eeRequestDevice(url)
      if (!req.ok) throw new Error(req.message)
      expect((await c.host.e2eeCheckDevice(url, req.data.id))).toEqual({ ok: true, data: false })
      const list = await a.host.e2eeDeviceRequests(url)
      const mine = list.ok ? list.data.find((r) => r.id === req.data.id) : undefined
      expect(mine?.code).toBe(req.data.code)
      expect((await a.host.e2eeApproveDevice(url, req.data.id)).ok).toBe(true)
      expect(await c.host.e2eeCheckDevice(url, req.data.id)).toEqual({ ok: true, data: true })
      const st = await c.host.e2eeStatus(url)
      expect(st.ok && st.data.unlocked).toBe(true)
      await until(() => c.statuses.at(-1)?.state === 'online' && c.statuses.at(-1)?.e2ee === 1, 'C 用核准的金鑰連上', 15000)
      await until(async () => (await text(c.reg, 'n1')) === '要給新裝置的內容', 'C 收到內容')

      // 別的帳號看不到這個帳號的請求
      const other = await device()
      expect((await other.host.e2eeSetup(url)).ok).toBe(true)
      const req2 = await c.host.e2eeRequestDevice(url)
      const theirs = await other.host.e2eeDeviceRequests(url)
      expect(req2.ok && theirs.ok && theirs.data).toEqual([])
      for (const d of [a, c, other]) await d.host.setSyncConfig(null)
    }, 60_000)

    it('端對端加密的分享連結帶金鑰：擁有者離線，拿到連結的人也能馬上看；關掉連結要換金鑰', async () => {
      const url = relayUrl()
      const a = await device()
      await addNote(a.reg, 'n1', '連結分享的內容')
      await addNote(a.reg, 'n2', '沒分享')
      await a.connect()
      await a.online()
      expect((await a.host.e2eeSetup(url)).ok).toBe(true)
      await a.online()
      expect((await a.host.e2eeEnable()).ok).toBe(true)
      await until(() => a.statuses.at(-1)?.state === 'online' && a.statuses.at(-1)?.e2ee === 1, 'A 用 E2EE 連上', 15000)
      const link = await a.host.relayCall<{ code: string }>(url, 'POST', `/api/rooms/${a.ws.id}/docs/n1/link`, { role: 'viewer' })
      if (!link.ok) throw new Error(link.message)
      const key = await a.host.e2eeLinkKey('n1')
      expect(key.ok, key.ok ? '' : key.message).toBe(true)
      const items = await a.host.relayCall<{ items: unknown[] }>(url, 'GET', `/api/invites/${link.data.code}/e2ee`)
      expect(items.ok && items.data.items.length).toBeGreaterThan(0)
      await a.host.setSyncConfig(null) // 擁有者離線

      // G 用連結註冊、設定金鑰，帶著連結金鑰加入
      const g = await device({ room: a.ws.id, login: false })
      expect((await g.host.relayRegister(url, { email: g.account.email, password: g.account.password, name: '訪客', invite: link.data.code })).ok).toBe(true)
      expect((await g.host.e2eeSetup(url)).ok).toBe(true)
      await g.host.e2eeAddLink(url, a.ws.id, link.data.code, key.ok ? key.data : '')
      await g.connect()
      await until(() => g.statuses.at(-1)?.state === 'online' && g.statuses.at(-1)?.guest === true && g.statuses.at(-1)?.e2ee === 1, 'G 不用等成員就連上', 15000)
      await until(async () => (await text(g.reg, 'n1')) === '連結分享的內容', 'G 拿到 n1')
      expect(await text(g.reg, 'n2')).toBe('')

      // 錯的連結金鑰：打不開，只能等成員
      const h = await device({ room: a.ws.id, login: false })
      expect((await h.host.relayRegister(url, { email: h.account.email, password: h.account.password, name: '另一位', invite: link.data.code })).ok).toBe(true)
      expect((await h.host.e2eeSetup(url)).ok).toBe(true)
      await h.host.e2eeAddLink(url, a.ws.id, link.data.code, 'A'.repeat(43))
      await h.connect()
      await until(() => h.statuses.at(-1)?.code === 'e2ee-no-key', 'H 拿不到金鑰')

      // 關掉連結：要換金鑰
      await a.connect()
      await a.online()
      expect((await a.host.relayCall(url, 'DELETE', `/api/rooms/${a.ws.id}/docs/n1/link`)).ok).toBe(true)
      const keys = await a.host.relayCall<{ rotate: boolean; generation: number }>(url, 'GET', `/api/rooms/${a.ws.id}/e2ee`)
      expect(keys.ok && (keys.data.rotate || keys.data.generation === 2)).toBe(true)
      for (const d of [a, g, h]) await d.host.setSyncConfig(null)
    }, 60_000)

    it('Relay 上的備份和搬家：下載備份；整個工作區（內容、圖片、成員）搬到另一個 room，同步跟著換過去；加密的也可以', async () => {
      const url = relayUrl()
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 8, 8])
      const a = await device()
      await addNote(a.reg, 'n1', '要搬家的內容')
      await a.connect()
      await a.online()
      const img = await a.host.putBlob(png, 'image/png')
      ;(await a.reg.acquire('n1')).getText('body').insert(0, `![](blob:${img.id})`)
      await a.reg.flush()
      await new Promise((r) => setTimeout(r, 300))

      const backup = await a.host.relayBackup()
      expect(backup.ok && new TextDecoder().decode(backup.data.data.subarray(0, 15))).toBe('SQLite format 3')
      expect(backup.ok && backup.data.fileName).toMatch(/\.sdbackup$/)

      const moved = await a.host.relayMove(url, `${a.ws.id}-moved`)
      expect(moved.ok, moved.ok ? '' : moved.message).toBe(true)
      expect(await a.host.getSyncConfig()).toEqual({ url, room: `${a.ws.id}-moved` })
      await a.online()
      const b = await device({ room: `${a.ws.id}-moved`, account: a.account })
      await b.connect()
      await b.online()
      await until(async () => (await text(b.reg, 'n1')).includes('要搬家的內容'), 'B 從新的 room 拿到內容')
      expect((await b.host.getBlob(img.id))?.data).toEqual(png)

      // 加密的工作區：內容綁定了 room ID，搬家時不能換 ID（搬到另一台 Relay 用同一個 ID 見 Relay 的整合測試）
      expect((await a.host.e2eeSetup(url)).ok).toBe(true)
      await a.online()
      expect((await a.host.e2eeEnable()).ok).toBe(true)
      await until(() => a.statuses.at(-1)?.e2ee === 1 && a.statuses.at(-1)?.state === 'online', 'A 用 E2EE 連上', 15000)
      const moved2 = await a.host.relayMove(url, `${a.ws.id}-e2ee`)
      expect(!moved2.ok && moved2.code).toBe('e2ee-room-id')
      expect(await a.host.getSyncConfig()).toEqual({ url, room: `${a.ws.id}-moved` })
      for (const d of [a, b]) await d.host.setSyncConfig(null)
    }, 60_000)

    it('退出工作區：成員移除自己、訪客拿掉分享；唯一的擁有者不能退出；刪掉本機的工作區', async () => {
      const url = relayUrl()
      const a = await device()
      await addNote(a.reg, 'n1', '內容')
      await a.connect()
      await a.online()
      const lastOwner = await a.host.leaveWorkspace()
      expect(!lastOwner.ok && lastOwner.code).toBe('last-owner')

      const invite = await a.host.relayCall<{ code: string }>(url, 'POST', `/api/rooms/${a.ws.id}/invites`, { role: 'editor' })
      const b = await device({ room: a.ws.id, login: false })
      expect((await b.host.relayRegister(url, { email: b.account.email, password: b.account.password, name: '乙', invite: invite.ok ? invite.data.code : '' })).ok).toBe(true)
      await b.connect()
      await until(() => b.statuses.at(-1)?.state === 'online', 'B 連上')
      const left = await b.host.leaveWorkspace()
      expect(left.ok, left.ok ? '' : left.message).toBe(true)
      expect(await b.host.getSyncConfig()).toBeNull()
      expect(b.statuses.at(-1)?.state).toBe('off')
      const members = await a.host.relayCall<{ email: string }[]>(url, 'GET', `/api/rooms/${a.ws.id}/members`)
      expect(members.ok && members.data.map((m) => m.email)).toEqual([a.account.email])
      expect(await text(b.reg, 'n1')).toBe('內容') // 本機的副本還在

      // 訪客：拿掉分享給自己的頁面
      const g = await device({ room: a.ws.id })
      expect((await a.host.relayCall(url, 'POST', `/api/rooms/${a.ws.id}/docs/n1/share`, { email: g.account.email, role: 'viewer' })).ok).toBe(true)
      await g.connect()
      await until(() => g.statuses.at(-1)?.guest === true && g.statuses.at(-1)?.state === 'online', 'G 以訪客連上')
      expect((await g.host.leaveWorkspace()).ok).toBe(true)
      const shares = await a.host.relayCall<{ users: unknown[] }>(url, 'GET', `/api/rooms/${a.ws.id}/docs/n1/share`)
      expect(shares.ok && shares.data.users).toEqual([])

      // 刪掉本機的工作區：目前打開的不能刪
      await expect(b.host.deleteWorkspace(b.ws.id)).rejects.toThrow()
      const other = await b.host.createWorkspace('另一個')
      await b.host.openWorkspace(other.id)
      await b.host.deleteWorkspace(b.ws.id)
      expect((await b.host.listWorkspaces()).map((w) => w.id)).toEqual([other.id])
      await a.host.setSyncConfig(null)
    })

    it('拒絕不合法的設定', async () => {
      const a = await device()
      await expect(a.host.setSyncConfig({ url: 'http://127.0.0.1:1', room: 'r' })).rejects.toThrow(/ws/)
      await expect(a.host.setSyncConfig({ url: relayUrl(), room: '../x' })).rejects.toThrow(/Room/)
      expect(await a.host.getSyncConfig()).toBeNull()
    })
  })
}

/**
 * GitHub 匯出、匯入的契約測試（接 @share-doc/github-bridge/global-setup 啟動的假 GitHub）。
 * makeHost 要把 GitHub API 的位址設成 githubApi()。
 */
export function runGitHubContract(name: string, makeHost: () => Promise<Host>, githubApi: () => string, githubToken: () => string) {
  describe(`GitHub 契約：${name}`, () => {
    let n = 0
    const newRepo = async () => {
      const repo = `me/${name.replace(/[^a-z]/gi, '')}-${Date.now()}-${n++}`
      await fetch(`${githubApi()}/_fake/repos`, { method: 'POST', body: JSON.stringify({ name: repo }) })
      return repo
    }
    const remoteFiles = async (repo: string) =>
      (await (await fetch(`${githubApi()}/_fake/files?repo=${encodeURIComponent(repo)}`)).json()) as Record<string, string> | null

    it('設定 repo 和 token、推送（沒變就不推）、從 GitHub 匯入成新的工作區', async () => {
      const host = await makeHost()
      const ws = await host.createWorkspace('要推的')
      await host.openWorkspace(ws.id)
      const reg = new DocRegistry(host)
      const tree = await reg.acquire('workspace')
      const m = new Y.Map<unknown>()
      tree.getMap('nodes').set('n1', m)
      m.set('kind', 'note')
      m.set('title', '推上去的筆記')
      m.set('parent', '')
      m.set('order', 'a0')
      m.set('trashed', false)
      ;(await reg.acquire('n1')).getText('body').insert(0, '# 在 GitHub 上')
      await reg.flush()

      const repo = await newRepo()
      expect(await host.getGitHubConfig()).toBeNull()
      await expect(host.pushToGitHub()).rejects.toThrow(/GitHub/)
      await expect(host.setGitHubConfig({ repo: '不合法', branch: '', autoPush: false })).rejects.toThrow(/owner\/name/)
      await host.setGitHubConfig({ repo: `https://github.com/${repo}`, branch: '', autoPush: false, token: githubToken() })
      expect(await host.getGitHubConfig()).toMatchObject({ repo, branch: '', autoPush: false, hasToken: true })
      expect(JSON.stringify(await host.listWorkspaces())).not.toContain(githubToken()) // token 不會出現在工作區清單

      const r = await host.pushToGitHub()
      expect(r.changed).toBe(true)
      expect((await remoteFiles(repo))?.['推上去的筆記.md']).toBe('# 在 GitHub 上')
      expect((await host.getGitHubConfig())?.lastPush?.commit).toBe(r.commit)
      expect((await host.pushToGitHub()).changed).toBe(false)

      // 改設定但不給 token：沿用原本的 token
      await host.setGitHubConfig({ repo, branch: '', autoPush: true })
      expect(await host.getGitHubConfig()).toMatchObject({ autoPush: true, hasToken: true })

      // 匯入成新的工作區（會打開它）
      const imported = await host.importFromGitHub({ repo, token: githubToken() })
      expect(imported.report.notes).toBe(1)
      expect(imported.workspace.name).toBe(repo.split('/')[1])
      const d = new Y.Doc()
      Y.applyUpdate(d, await host.openDoc('n1'))
      expect(d.getText('body').toString()).toBe('# 在 GitHub 上')
      expect(await host.getGitHubConfig()).toBeNull() // 新的工作區沒有 GitHub 設定

      // 移除設定
      await host.openWorkspace(ws.id)
      await host.setGitHubConfig(null)
      expect(await host.getGitHubConfig()).toBeNull()
    })
  })
}
