import { runGitHubContract, runHostContract, runSyncContract } from '@share-doc/host-api/contract'
import { describe, expect, inject, it } from 'vitest'
import * as Y from 'yjs'
import { createWasmHost } from '../src'

let n = 0
const fresh = () => createWasmHost({ prefix: `sd-test-${Date.now()}-${n++}`, githubApi: inject('githubApi') })

runHostContract('web（wasm + IndexedDB）', async () => fresh())
runSyncContract('web（wasm + IndexedDB）', async () => fresh(), () => inject('relayUrl'))
runGitHubContract('web（wasm + IndexedDB）', async () => fresh(), () => inject('githubApi'), () => inject('githubToken'))

describe('host-wasm', () => {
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
