// Web 版的帳號私鑰儲存：瀏覽器沒有系統鑰匙圈，私鑰用一把 WebCrypto「不可匯出」的 AES-GCM 金鑰加密後存在 IndexedDB。
// 網頁上的程式拿得到解密後的私鑰（需要它來同步），但拿不出那把 AES 金鑰本身：只複製 IndexedDB 的檔案解不開。
// 這比桌面版（私鑰只在 main process）弱，使用者已經接受（docs/architecture.md 6.1）。
import type { AccountKeyStore } from '@share-doc/sync-client'
import { done, openDb, req } from './idb'

export function webCryptoKeyStore(prefix: string): AccountKeyStore {
  let dbp: Promise<IDBDatabase> | null = null
  const db = () =>
    (dbp ??= openDb(`${prefix}-keys`, 1, (d) => {
      d.createObjectStore('wrap')
      d.createObjectStore('secrets')
    }))
  /** 包私鑰用的 AES 金鑰：第一次用時產生（extractable = false），之後從 IndexedDB 拿回同一把。 */
  const wrapKey = async (): Promise<CryptoKey> => {
    const d = await db()
    const existing = (await req(d.transaction('wrap', 'readonly').objectStore('wrap').get('aes'))) as CryptoKey | undefined
    if (existing) return existing
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    const tx = d.transaction('wrap', 'readwrite')
    tx.objectStore('wrap').put(key, 'aes')
    await done(tx)
    return key
  }
  return {
    async get(name) {
      const d = await db()
      const row = (await req(d.transaction('secrets', 'readonly').objectStore('secrets').get(name))) as { iv: Uint8Array; ct: ArrayBuffer } | undefined
      if (!row) return null
      try {
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: row.iv as BufferSource }, await wrapKey(), row.ct)
        return new TextDecoder().decode(plain)
      } catch {
        return null // 包裝金鑰不見了（例如清掉了部分網站資料）：當作沒有
      }
    },
    async set(name, value) {
      const d = await db()
      if (value === null) {
        const tx = d.transaction('secrets', 'readwrite')
        tx.objectStore('secrets').delete(name)
        await done(tx)
        return
      }
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await wrapKey(), new TextEncoder().encode(value))
      const tx = d.transaction('secrets', 'readwrite')
      tx.objectStore('secrets').put({ iv, ct }, name)
      await done(tx)
    },
  }
}

/** 記憶體裡的儲存（測試用）。 */
export function memoryKeyStore(): AccountKeyStore {
  const m = new Map<string, string>()
  return {
    get: (k) => m.get(k) ?? null,
    set: (k, v) => void (v === null ? m.delete(k) : m.set(k, v)),
  }
}
