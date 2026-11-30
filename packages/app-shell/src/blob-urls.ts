import type { Host } from '@share-doc/host-api'

/** 把 `blob:<id>` 轉成 object URL，結果會快取（同一個 workspace 內 blob 不會變）。 */
export function createBlobUrlResolver(host: Host) {
  const cache = new Map<string, Promise<string | null>>()
  return (url: string): Promise<string | null> => {
    const m = /^blob:([0-9a-f]{64})$/.exec(url)
    if (!m) return Promise.resolve(/^data:image\//.test(url) ? url : null)
    const id = m[1]!
    let p = cache.get(id)
    if (!p) {
      p = host.getBlob(id).then((b) => (b ? URL.createObjectURL(new Blob([b.data as BlobPart], { type: b.mime })) : null))
      cache.set(id, p)
    }
    return p
  }
}
