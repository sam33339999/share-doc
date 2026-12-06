// 圖片欄位的來源：模型給的是本機路徑、http(s) 網址或 data: URL，這裡讀進來並確認「真的是圖片」。
//
// 類型看內容開頭的幾個位元組，不看副檔名或伺服器說的 Content-Type：
// 模型可能被頁面裡的文字騙去上傳別的檔案（例如私鑰），只收看得出是圖片的內容，這條路就走不通。
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 透過 MCP 加入的圖片，單張的大小上限。 */
export const MAX_IMAGE_BYTES = 25 * 1024 * 1024

const FETCH_TIMEOUT_MS = 30_000

export interface LoadedImage {
  data: Uint8Array
  mime: string
  name: string
}

/** 讀不到、太大、不是圖片：訊息會原樣回給模型。 */
export class ImageError extends Error {}

const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif', 'image/svg+xml': 'svg' }

const ascii = (d: Uint8Array, from: number, to: number) => String.fromCharCode(...d.subarray(from, to))

/** 從內容判斷圖片類型；不是 App 顯示得出來的圖片就回傳 null。 */
export function sniffImage(d: Uint8Array): string | null {
  if (d.length >= 8 && d[0] === 0x89 && ascii(d, 1, 4) === 'PNG') return 'image/png'
  if (d.length >= 3 && d[0] === 0xff && d[1] === 0xd8 && d[2] === 0xff) return 'image/jpeg'
  if (d.length >= 6 && (ascii(d, 0, 6) === 'GIF87a' || ascii(d, 0, 6) === 'GIF89a')) return 'image/gif'
  if (d.length >= 12 && ascii(d, 0, 4) === 'RIFF' && ascii(d, 8, 12) === 'WEBP') return 'image/webp'
  if (d.length >= 12 && ascii(d, 4, 8) === 'ftyp' && ['avif', 'avis'].includes(ascii(d, 8, 12))) return 'image/avif'
  // SVG 是文字：開頭（BOM、空白、XML 宣告、註解、DOCTYPE 之後）要是 <svg
  const head = new TextDecoder().decode(d.subarray(0, 4096)).replace(/^﻿/, '')
  if (/^\s*(<\?xml[^>]*\?>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE\s+svg[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(head)) return 'image/svg+xml'
  return null
}

function finish(data: Uint8Array, name: string, what: string): LoadedImage {
  if (data.length > MAX_IMAGE_BYTES) throw new ImageError(`${what} 超過 ${MAX_IMAGE_BYTES / 1024 / 1024} MB。`)
  const mime = sniffImage(data)
  if (!mime) throw new ImageError(`${what} 不是圖片（只收 PNG、JPEG、GIF、WebP、AVIF、SVG）。`)
  const clean = name.replace(/[\\/\0]/g, '').trim()
  return { data, mime, name: /\.[A-Za-z0-9]{2,5}$/.test(clean) ? clean : `${clean || 'image'}.${EXT[mime]}` }
}

async function fromUrl(src: string): Promise<LoadedImage> {
  let res: Response
  try {
    res = await fetch(src, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), redirect: 'follow' })
  } catch (e) {
    throw new ImageError(`下載不了 ${src}（${e instanceof Error ? e.message : String(e)}）。`)
  }
  if (!res.ok) throw new ImageError(`下載不了 ${src}（HTTP ${res.status}）。`)
  if (Number(res.headers.get('content-length') ?? 0) > MAX_IMAGE_BYTES) throw new ImageError(`${src} 超過 ${MAX_IMAGE_BYTES / 1024 / 1024} MB。`)
  // 邊讀邊算大小：沒有 Content-Length 的回應也不會整個讀進記憶體才發現太大
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = res.body?.getReader()
  while (reader) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > MAX_IMAGE_BYTES) {
      await reader.cancel().catch(() => {})
      throw new ImageError(`${src} 超過 ${MAX_IMAGE_BYTES / 1024 / 1024} MB。`)
    }
    chunks.push(value)
  }
  const data = new Uint8Array(size)
  let at = 0
  for (const c of chunks) {
    data.set(c, at)
    at += c.length
  }
  let name = ''
  try {
    name = decodeURIComponent(basename(new URL(res.url || src).pathname))
  } catch {
    /* 檔名解不出來就用預設的 */
  }
  return finish(data, name, src)
}

function fromDataUrl(src: string): LoadedImage {
  const m = /^data:([^;,]*)((?:;[^;,]*)*),(.*)$/s.exec(src)
  if (!m) throw new ImageError('data: URL 的格式不對。')
  const data = /;base64/i.test(m[2]!) ? new Uint8Array(Buffer.from(m[3]!, 'base64')) : new TextEncoder().encode(decodeURIComponent(m[3]!))
  return finish(data, '', 'data: URL')
}

async function fromPath(src: string): Promise<LoadedImage> {
  let path = src.startsWith('file://') ? fileURLToPath(src) : src
  if (path === '~' || path.startsWith('~/')) path = join(homedir(), path.slice(1))
  if (!isAbsolute(path)) throw new ImageError(`「${src}」要是完整路徑（例如 /home/me/圖片/a.png）、http(s) 網址，或這一格已經有的圖片檔名。`)
  const st = await stat(path).catch(() => null)
  if (!st?.isFile()) throw new ImageError(`找不到檔案 ${path}。`)
  if (st.size > MAX_IMAGE_BYTES) throw new ImageError(`${path} 超過 ${MAX_IMAGE_BYTES / 1024 / 1024} MB。`)
  return finish(new Uint8Array(await readFile(path)), basename(path), path)
}

/** 讀一張圖片：http(s) 網址、data: URL、file:// 或本機的完整路徑（`~/` 開頭也可以）。 */
export function loadImage(src: string): Promise<LoadedImage> {
  if (/^https?:\/\//i.test(src)) return fromUrl(src)
  if (/^data:/i.test(src)) return Promise.resolve().then(() => fromDataUrl(src))
  return fromPath(src)
}
