import { DocRegistry } from '@share-doc/host-api'
import { runGitHubContract, runHostContract, runSyncContract } from '@share-doc/host-api/contract'
import { describe, expect, inject, it, vi } from 'vitest'
import * as Y from 'yjs'
import { createWasmHost } from '../src'

let n = 0
const fresh = () => createWasmHost({ prefix: `sd-test-${Date.now()}-${n++}`, githubApi: inject('githubApi') })

runHostContract('web（wasm + IndexedDB）', async () => fresh())
runSyncContract('web（wasm + IndexedDB）', async () => fresh(), () => inject('relayUrl'))
runGitHubContract('web（wasm + IndexedDB）', async () => fresh(), () => inject('githubApi'), () => inject('githubToken'))

describe('host-wasm', () => {
  it('搜尋索引存在 IndexedDB：換工作區時存起來，重新開啟後搜得到，之後改的也搜得到', async () => {
    const prefix = `sd-search-${Date.now()}`
    const a = createWasmHost({ prefix })
    const w = await a.createWorkspace('w')
    const other = await a.createWorkspace('o')
    await a.openWorkspace(w.id)
    const reg = new DocRegistry(a)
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
    expect((await a.search('crdt')).map((h) => h.id)).toEqual(['n1'])
    await a.openWorkspace(other.id) // 換工作區：關掉之前存索引

    const db = await new Promise<IDBDatabase>((r) => {
      const q = indexedDB.open(`${prefix}-ws-${w.id}`)
      q.onsuccess = () => r(q.result)
    })
    const saved = await new Promise<unknown>((r) => {
      const q = db.transaction('meta').objectStore('meta').get('search-index')
      q.onsuccess = () => r(q.result)
    })
    db.close()
    expect(saved).toBeInstanceOf(Uint8Array)

    const b = createWasmHost({ prefix })
    await b.openWorkspace(w.id)
    expect((await b.search('同步')).map((h) => h.id)).toEqual(['n1'])
    const reg2 = new DocRegistry(b)
    ;(await reg2.acquire('n1')).getText('body').insert(0, '新的關鍵字 ')
    await reg2.flush()
    expect((await b.search('關鍵字')).map((h) => h.id)).toEqual(['n1'])
  })

  it('超過門檻會合併成快照，重新開啟後內容一致', async () => {
    const prefix = `sd-compact-${Date.now()}`
    const host = createWasmHost({ prefix })
    const w = await host.createWorkspace('w')
    await host.openWorkspace(w.id)
    const doc = new Y.Doc()
    const pending: Promise<void>[] = []
    doc.on('update', (u: Uint8Array) => pending.push(host.pushUpdate('n', u)))
    for (let i = 0; i < 230; i++) doc.getText('body').insert(i, String(i % 10))
    await Promise.all(pending)

    // 用新的 Host（等同重新整理頁面）讀回來
    const again = createWasmHost({ prefix })
    await again.openWorkspace(w.id)
    const copy = new Y.Doc()
    Y.applyUpdate(copy, await again.openDoc('n'))
    expect(copy.getText('body').toString()).toBe(doc.getText('body').toString())

    // IndexedDB 裡只剩快照 + 不到門檻數量的 update
    const db = await new Promise<IDBDatabase>((r) => {
      const req = indexedDB.open(`${prefix}-ws-${w.id}`)
      req.onsuccess = () => r(req.result)
    })
    const count = await new Promise<number>((r) => {
      const req = db.transaction('updates').objectStore('updates').count()
      req.onsuccess = () => r(req.result)
    })
    expect(count).toBeLessThan(200)
    db.close()
  })

  it('同一個工作區開在兩個分頁：互相收到修改；合併快照時不會弄丟另一個分頁剛寫的', async () => {
    const prefix = `sd-tabs-${Date.now()}`
    const a = createWasmHost({ prefix })
    const w = await a.createWorkspace('w')
    await a.openWorkspace(w.id)
    const b = createWasmHost({ prefix }) // 同一份 IndexedDB、同一個 BroadcastChannel：等同另一個分頁
    await b.openWorkspace(w.id)
    const seenByB: Uint8Array[] = []
    b.onUpdate('n', (u) => seenByB.push(u))

    const da = new Y.Doc()
    const db = new Y.Doc()
    const pa: Promise<void>[] = []
    const pb: Promise<void>[] = []
    da.on('update', (u: Uint8Array, origin: unknown) => origin !== 'remote' && pa.push(a.pushUpdate('n', u)))
    db.on('update', (u: Uint8Array, origin: unknown) => origin !== 'remote' && pb.push(b.pushUpdate('n', u)))
    // B 寫的會廣播給 A
    for (let i = 0; i < 5; i++) db.getText('b').insert(i, 'B')
    await Promise.all(pb)
    // 另一個分頁剛寫進 IndexedDB、廣播還沒到 A 的修改（直接寫進去，不廣播）
    const late = new Y.Doc()
    late.getText('c').insert(0, '還沒廣播到')
    const idb = await new Promise<IDBDatabase>((r) => {
      const req = indexedDB.open(`${prefix}-ws-${w.id}`)
      req.onsuccess = () => r(req.result)
    })
    await new Promise<void>((r) => {
      const tx = idb.transaction('updates', 'readwrite')
      tx.objectStore('updates').add({ docId: 'n', data: Y.encodeStateAsUpdate(late) })
      tx.oncomplete = () => r()
    })
    idb.close()
    // A 寫到超過合併的門檻：合併時要把 IndexedDB 裡別的分頁的修改也算進快照
    for (let i = 0; i < 230; i++) da.getText('a').insert(i, 'A')
    await Promise.all(pa)
    await vi.waitFor(() => expect(seenByB.length).toBeGreaterThan(0)) // B 即時收到 A 的修改

    const again = createWasmHost({ prefix })
    await again.openWorkspace(w.id)
    const copy = new Y.Doc()
    Y.applyUpdate(copy, await again.openDoc('n'))
    expect(copy.getText('a').toString()).toBe('A'.repeat(230))
    expect(copy.getText('b').toString()).toBe('BBBBB')
    expect(copy.getText('c').toString()).toBe('還沒廣播到')
  })

  it('舊版（IndexedDB 版本 1）的工作區打開時升級，原本的資料還在，可以清理 blob', async () => {
    const prefix = `sd-upgrade-${Date.now()}`
    const host = createWasmHost({ prefix })
    const w = await host.createWorkspace('w')
    // 用 v0.7.0 的格式建立工作區的資料庫，放一個 blob
    const id = 'a'.repeat(64)
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(`${prefix}-ws-${w.id}`, 1)
      req.onupgradeneeded = () => {
        const db = req.result
        db.createObjectStore('snapshots', { keyPath: 'docId' })
        db.createObjectStore('updates', { keyPath: 'seq', autoIncrement: true }).createIndex('docId', 'docId')
        db.createObjectStore('blobs', { keyPath: 'id' }).put({ id, mime: 'image/png', data: new Uint8Array([1]) })
      }
      req.onsuccess = () => {
        req.result.close()
        resolve()
      }
      req.onerror = () => reject(req.error)
    })
    await host.openWorkspace(w.id)
    expect((await host.getBlob(id))?.mime).toBe('image/png')
    const tree = new Y.Doc()
    tree.getMap('nodes').set('n1', new Y.Map(Object.entries({ kind: 'note', title: 'n1', parent: '', order: 'a0', trashed: false })))
    await host.pushUpdate('workspace', Y.encodeStateAsUpdate(tree))
    expect(await host.collectUnusedBlobs({ now: 0, graceMs: 10 })).toMatchObject({ used: 0, pending: 1 })
    expect(await host.collectUnusedBlobs({ now: 10, graceMs: 10 })).toMatchObject({ deleted: [id], freed: 1 })
    expect(await host.getBlob(id)).toBeNull()
  })

  it('不合法的 update 不會被寫入', async () => {
    const host = fresh()
    const w = await host.createWorkspace('w')
    await host.openWorkspace(w.id)
    await expect(host.pushUpdate('n', new Uint8Array([0xff, 1, 2]))).rejects.toThrow()
  })
})
