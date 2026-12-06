// HTML 頁面附帶的檔案：解 zip、存成 blob、讀回來準備給沙盒。資料結構見 packages/model/src/site.ts，
// 怎麼在沙盒裡跑起來見 packages/editor/src/html-bundle.ts。
import { prepareBundle, type BundleFile, type PreparedBundle } from '@share-doc/editor'
import type { Host } from '@share-doc/host-api'
import { cleanSitePaths, readSite, setTextTo, SITE_MAX_BYTES, SITE_MAX_FILES, SITE_ROOT, siteEntryCandidates, siteMime, writeSite, type Site } from '@share-doc/model'
import { useEffect, useState } from 'react'
import type * as Y from 'yjs'
import { useHost } from './host-context'

/** zip 不能用的原因（UI 依 code 顯示說明）。 */
export class SiteZipError extends Error {
  constructor(readonly code: 'invalid' | 'empty' | 'noHtml' | 'tooMany' | 'tooBig') {
    super(code)
  }
}

export interface SiteZip {
  /** 整理過的路徑 → 內容。 */
  files: Map<string, Uint8Array>
  /** 可以當入口的 HTML，最可能的排第一個（至少一個）。 */
  candidates: string[]
}

/** 解開 zip 並整理路徑（拿掉雜檔和包在外面的那一層資料夾）。不能用時丟 SiteZipError。 */
export async function readSiteZip(data: Uint8Array): Promise<SiteZip> {
  const { unzipSync } = await import('fflate') // 只有上傳、下載時用得到，不放進主 bundle
  let total = 0
  let raw: Record<string, Uint8Array>
  try {
    raw = unzipSync(data, {
      // 解壓縮之前先看標頭寫的大小，太大就不解（zip 炸彈）
      filter: (f) => {
        if (f.name.endsWith('/')) return false
        total += f.originalSize
        if (total > SITE_MAX_BYTES) throw new SiteZipError('tooBig')
        return true
      },
    })
  } catch (e) {
    throw e instanceof SiteZipError ? e : new SiteZipError('invalid')
  }
  const files = new Map<string, Uint8Array>()
  for (const [from, to] of cleanSitePaths(Object.keys(raw))) files.set(to, raw[from]!)
  if (!files.size) throw new SiteZipError('empty')
  if (files.size > SITE_MAX_FILES) throw new SiteZipError('tooMany')
  const candidates = siteEntryCandidates([...files.keys()])
  if (!candidates.length) throw new SiteZipError('noHtml')
  return { files, candidates }
}

/**
 * 把一包檔案放進頁面：入口的 HTML 變成正文，其他檔案存成 blob、寫進清單。原本附帶的檔案整個換掉。
 * 正文只改有差的行，所以重新上傳時別人的游標、版本歷史的差異都還看得懂。
 */
export async function applySiteZip(host: Pick<Host, 'putBlob'>, doc: Y.Doc, zip: SiteZip, entry: string): Promise<Site> {
  const html = zip.files.get(entry)
  if (!html) throw new SiteZipError('noHtml')
  const files: Site['files'] = {}
  for (const [path, data] of zip.files) {
    if (path === entry) continue
    const mime = siteMime(path)
    const ref = await host.putBlob(data, mime)
    files[path] = { id: ref.id, mime, size: data.byteLength }
  }
  const site = { entry, files }
  doc.transact(() => {
    writeSite(doc, site)
    setTextTo(doc.getText('body'), new TextDecoder().decode(html).replace(/^﻿/, ''))
  })
  return site
}

/** 一次最多同時讀幾個 blob（沒下載過的要跟 Relay 拿）。 */
const LOAD_CONCURRENCY = 8

/** 讀出清單裡所有檔案的內容。讀不到的（還沒同步到）列在 missing。 */
export async function loadSiteFiles(host: Pick<Host, 'getBlob'>, site: Site): Promise<{ files: Map<string, BundleFile>; missing: string[] }> {
  const files = new Map<string, BundleFile>()
  const missing: string[] = []
  const queue = Object.entries(site.files)
  const worker = async () => {
    for (let next = queue.pop(); next; next = queue.pop()) {
      const [path, f] = next
      const blob = await host.getBlob(f.id).catch(() => null)
      // MIME 用清單裡的（依副檔名）：加密的工作區從 Relay 拿回來的 blob 不一定帶著原本的 MIME
      if (blob) files.set(path, { mime: f.mime, data: blob.data })
      else missing.push(path)
    }
  }
  await Promise.all(Array.from({ length: LOAD_CONCURRENCY }, worker))
  return { files, missing: missing.sort() }
}

/** 整包打成 zip（入口用現在的正文）。 */
export async function zipSite(host: Pick<Host, 'getBlob'>, site: Site, body: string): Promise<Uint8Array> {
  const { zipSync, strToU8 } = await import('fflate')
  const { files } = await loadSiteFiles(host, site)
  const out: Record<string, Uint8Array> = { [site.entry]: strToU8(body) }
  for (const [path, f] of files) out[path] = f.data
  return zipSync(out)
}

/** 這一頁附帶的檔案（沒有就是 null），清單改了會更新。 */
export function useSite(doc: Y.Doc | null): Site | null {
  const [site, setSite] = useState<Site | null>(() => (doc ? readSite(doc) : null))
  useEffect(() => {
    if (!doc) return void setSite(null)
    const m = doc.getMap(SITE_ROOT)
    // 內容一樣就沿用舊的物件：下面要靠它判斷要不要重新讀檔案
    const update = () => setSite((prev) => {
      const next = readSite(doc)
      return JSON.stringify(prev) === JSON.stringify(next) ? prev : next
    })
    update()
    m.observe(update)
    return () => m.unobserve(update)
  }, [doc])
  return site
}

export type SiteBundle = { status: 'loading' } | { status: 'ready'; bundle: PreparedBundle; files: Map<string, BundleFile>; missing: string[] }

/** 讀出這包檔案並準備好給沙盒（CSS、JS 的改寫只做一次）。沒有附帶檔案時是 null。 */
export function useSiteBundle(site: Site | null): SiteBundle | null {
  const { host } = useHost()
  const [state, setState] = useState<{ site: Site; bundle: SiteBundle } | null>(null)
  useEffect(() => {
    if (!site) return
    let alive = true
    void loadSiteFiles(host, site).then(({ files, missing }) => {
      if (alive) setState({ site, bundle: { status: 'ready', bundle: prepareBundle(files, site.entry), files, missing } })
    })
    return () => {
      alive = false
    }
  }, [host, site])
  if (!site) return null
  return state?.site === site ? state.bundle : { status: 'loading' }
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}
