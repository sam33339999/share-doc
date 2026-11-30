import type { Host } from '@share-doc/host-api'

export const blobIdOf = (url: string) => /^blob:([0-9a-f]{64})$/.exec(url)?.[1] ?? null

/** 把 `blob:<id>` 轉成 object URL，並帶回 MIME 類型。結果會快取（同一個 workspace 內 blob 不會變）。 */
export function createBlobResolver(host: Host) {
  const cache = new Map<string, Promise<{ url: string; mime: string } | null>>()
  return (url: string): Promise<{ url: string; mime: string } | null> => {
    const id = blobIdOf(url)
    if (!id) return Promise.resolve(/^data:image\//.test(url) ? { url, mime: url.slice(5, url.indexOf(';')) } : null)
    let p = cache.get(id)
    if (!p) {
      p = host.getBlob(id).then((b) => (b ? { url: URL.createObjectURL(new Blob([b.data as BlobPart], { type: b.mime })), mime: b.mime } : null))
      cache.set(id, p)
    }
    return p
  }
}
