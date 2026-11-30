import * as Y from 'yjs'
import type { Host } from './host'

/** 標記「這筆 update 來自 Host」，避免它又被送回 Host。 */
export const HOST_ORIGIN = Symbol('share-doc/host')

interface Entry {
  doc: Y.Doc
  ready: Promise<Y.Doc>
  refs: number
  dispose: () => void
}

/**
 * 管理 UI 端的 Y.Doc 副本：同一份文件只會有一個實例，
 * 本地修改送給 Host，Host 送來的修改套用時標記 HOST_ORIGIN。
 */
export class DocRegistry {
  private entries = new Map<string, Entry>()
  private pending = new Set<Promise<void>>()
  private errorHandler: (e: unknown) => void = (e) => console.error('[share-doc] pushUpdate 失敗', e)

  constructor(private host: Host) {}

  onError(handler: (e: unknown) => void) {
    this.errorHandler = handler
  }

  /** 取得文件；呼叫端用完要呼叫 release。 */
  acquire(docId: string): Promise<Y.Doc> {
    let entry = this.entries.get(docId)
    if (!entry) {
      const doc = new Y.Doc()
      const onLocal = (update: Uint8Array, origin: unknown) => {
        if (origin === HOST_ORIGIN) return
        const p = this.host.pushUpdate(docId, update).catch(this.errorHandler)
        this.pending.add(p)
        void p.finally(() => this.pending.delete(p))
      }
      const unsubscribe = this.host.onUpdate(docId, (u) => Y.applyUpdate(doc, u, HOST_ORIGIN))
      const ready = this.host.openDoc(docId).then((state) => {
        Y.applyUpdate(doc, state, HOST_ORIGIN)
        doc.on('update', onLocal)
        return doc
      })
      entry = {
        doc,
        ready,
        refs: 0,
        dispose: () => {
          doc.off('update', onLocal)
          unsubscribe()
          doc.destroy()
        },
      }
      this.entries.set(docId, entry)
    }
    entry.refs++
    return entry.ready
  }

  release(docId: string) {
    const entry = this.entries.get(docId)
    if (!entry) return
    if (--entry.refs <= 0) {
      this.entries.delete(docId)
      void entry.ready.then(() => entry.dispose())
    }
  }

  /** 等所有送往 Host 的 update 都完成（關閉前、測試時使用）。 */
  async flush() {
    while (this.pending.size) await Promise.all([...this.pending])
  }

  /** 換 workspace 時清掉所有文件。 */
  clear() {
    for (const e of this.entries.values()) void e.ready.then(() => e.dispose())
    this.entries.clear()
  }
}
