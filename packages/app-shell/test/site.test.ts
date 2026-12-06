import { strToU8, zipSync } from 'fflate'
import { readSite } from '@share-doc/model'
import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { applySiteZip, loadSiteFiles, readSiteZip, SiteZipError, zipSite } from '../src/site'

/** 假的 blob 儲存：ID 是流水號補成 64 個十六進位字元。 */
function fakeHost() {
  const blobs = new Map<string, { mime: string; data: Uint8Array }>()
  return {
    blobs,
    putBlob: async (data: Uint8Array, mime: string) => {
      const id = blobs.size.toString(16).padStart(64, '0')
      blobs.set(id, { mime, data })
      return { id, mime, size: data.byteLength }
    },
    getBlob: async (id: string) => blobs.get(id) ?? null,
  }
}

const code = async (p: Promise<unknown>) => p.then(() => 'ok', (e) => (e instanceof SiteZipError ? e.code : String(e)))

describe('上傳一包 zip 做成 HTML 頁面', () => {
  it('解開：拿掉包在外面的資料夾和雜檔，列出可以當入口的 HTML', async () => {
    const zip = await readSiteZip(zipSync({
      'my-app/': new Uint8Array(),
      'my-app/main.html': strToU8('<h1>hi</h1>'),
      'my-app/pages/about.html': strToU8('about'),
      'my-app/js/app.js': strToU8('1'),
      '__MACOSX/my-app/._main.html': strToU8('junk'),
    }))
    expect([...zip.files.keys()].sort()).toEqual(['js/app.js', 'main.html', 'pages/about.html'])
    expect(zip.candidates).toEqual(['main.html', 'pages/about.html'])
  })

  it('不能用的 zip 說得出原因', async () => {
    expect(await code(readSiteZip(strToU8('not a zip')))).toBe('invalid')
    expect(await code(readSiteZip(zipSync({})))).toBe('empty')
    expect(await code(readSiteZip(zipSync({ 'a.js': strToU8('1'), 'b.css': strToU8('2') })))).toBe('noHtml')
  })

  it('放進頁面：入口變成正文，其他檔案存成 blob；再上傳一次整個換掉；下載回來內容一樣', async () => {
    const host = fakeHost()
    const doc = new Y.Doc()
    doc.getText('body').insert(0, '舊的內容')
    const first = { 'index.html': strToU8('﻿<script src="js/app.js"></script>'), 'js/app.js': strToU8('console.log(1)'), 'img/a.png': new Uint8Array([1, 2, 3]) }
    await applySiteZip(host, doc, await readSiteZip(zipSync(first)), 'index.html')
    expect(doc.getText('body').toString()).toBe('<script src="js/app.js"></script>')
    const site = readSite(doc)!
    expect(site.entry).toBe('index.html')
    expect(Object.fromEntries(Object.entries(site.files).map(([p, f]) => [p, [f.mime, f.size]]))).toEqual({ 'js/app.js': ['text/javascript', 14], 'img/a.png': ['image/png', 3] })
    const { files, missing } = await loadSiteFiles(host, site)
    expect(missing).toEqual([])
    expect(new TextDecoder().decode(files.get('js/app.js')!.data)).toBe('console.log(1)')

    const { unzipSync } = await import('fflate')
    const back = unzipSync(await zipSite(host, site, doc.getText('body').toString()))
    expect(Object.keys(back).sort()).toEqual(['img/a.png', 'index.html', 'js/app.js'])
    expect(new TextDecoder().decode(back['index.html'])).toBe('<script src="js/app.js"></script>')

    await applySiteZip(host, doc, await readSiteZip(zipSync({ 'v2/start.html': strToU8('<p>v2</p>'), 'v2/x.css': strToU8('p{}') })), 'start.html')
    expect(doc.getText('body').toString()).toBe('<p>v2</p>')
    expect(Object.keys(readSite(doc)!.files)).toEqual(['x.css'])
  })

  it('還沒同步到的檔案列在 missing', async () => {
    const { missing } = await loadSiteFiles(fakeHost(), { entry: 'index.html', files: { 'a.js': { id: 'f'.repeat(64), mime: 'text/javascript', size: 1 } } })
    expect(missing).toEqual(['a.js'])
  })
})
