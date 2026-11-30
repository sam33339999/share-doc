import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { NativeWorkspace } from '../index.js'

const dir = mkdtempSync(join(tmpdir(), 'sd-native-'))
// Windows 不允許刪除還開著的 SQLite 檔案；暫存目錄刪不掉也沒關係。
afterAll(() => {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

describe('NativeWorkspace（napi）', () => {
  it('Yjs 的 update 能被 yrs 套用，重開檔案後內容一致（含中文與 emoji）', () => {
    const path = join(dir, 'a.sqlite')
    const ws = NativeWorkspace.open(path)
    const doc = new Y.Doc()
    doc.on('update', (u: Uint8Array) => ws.applyUpdate('n1', Buffer.from(u)))
    const text = doc.getText('body')
    text.insert(0, '# 標題\n\n哈囉 world 👋')
    text.insert(5, '中文')
    text.delete(0, 2)

    const reopened = NativeWorkspace.open(path)
    const fresh = new Y.Doc()
    Y.applyUpdate(fresh, reopened.loadDoc('n1'))
    expect(fresh.getText('body').toString()).toBe(text.toString())
    expect(reopened.listDocs()).toEqual(['n1'])
  })

  it('拒絕壞掉的 update 與不合法的 ID', () => {
    const ws = NativeWorkspace.openInMemory()
    expect(() => ws.applyUpdate('n1', Buffer.from([0xff, 1, 2]))).toThrow()
    expect(() => ws.loadDoc('../etc')).toThrow()
  })

  it('blob 以內容雜湊命名', () => {
    const ws = NativeWorkspace.openInMemory()
    const ref = ws.putBlob(Buffer.from('png-bytes'), 'image/png')
    expect(ref.id).toMatch(/^[0-9a-f]{64}$/)
    expect(ws.putBlob(Buffer.from('png-bytes'), 'image/png').id).toBe(ref.id)
    const blob = ws.getBlob(ref.id)
    expect(blob?.mime).toBe('image/png')
    expect(Buffer.from(blob!.data).toString()).toBe('png-bytes')
    expect(ws.getBlob('0'.repeat(64))).toBeNull()
  })
})
