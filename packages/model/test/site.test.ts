import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { cleanSitePaths, isSiteVendor, joinSitePath, normalizeSitePath, readSite, siteEntryCandidates, siteMime, writeSite } from '../src/site'

const ID = 'a'.repeat(64)

describe('HTML 頁面附帶的檔案', () => {
  it('寫入、讀出、清掉', () => {
    const doc = new Y.Doc()
    expect(readSite(doc)).toBeNull()
    writeSite(doc, { entry: 'index.html', files: { 'js/app.js': { id: ID, mime: 'text/javascript', size: 12 } } })
    expect(readSite(doc)).toEqual({ entry: 'index.html', files: { 'js/app.js': { id: ID, mime: 'text/javascript', size: 12 } } })
    writeSite(doc, null)
    expect(readSite(doc)).toBeNull()
  })

  it('別人寫進來的清單：不合法的路徑和 blob ID 不要', () => {
    const doc = new Y.Doc()
    doc.getMap('site').set('bundle', {
      entry: './dist/index.html',
      files: { '../x.js': { id: ID, mime: 'a', size: 1 }, 'ok.js': { id: ID, mime: 'a', size: 1 }, 'bad.js': { id: 'nope', mime: 'a', size: 1 }, 'dist/index.html': { id: ID, mime: 'a', size: 1 } },
    })
    expect(readSite(doc)).toEqual({ entry: 'dist/index.html', files: { 'ok.js': { id: ID, mime: 'a', size: 1 } } })
  })

  it('路徑', () => {
    expect(normalizeSitePath('.\\a\\.\\b.js')).toBe('a/b.js')
    expect(normalizeSitePath('a/../b')).toBeNull()
    expect(joinSitePath('a/b', '../c/./d.css')).toBe('a/c/d.css')
    expect(joinSitePath('a', '../../x')).toBeNull()
    expect(siteMime('a/B.MJS')).toBe('text/javascript')
    expect(siteMime('a/.env')).toBe('application/octet-stream')
  })

  it('整理 zip：拿掉雜檔和包在外面的那一層資料夾', () => {
    const m = cleanSitePaths(['out/', 'out/dist/index.html', 'out/dist/app.js', '__MACOSX/out/._x', 'out/.DS_Store', 'out/../evil.js'])
    expect([...m]).toEqual([['out/dist/index.html', 'index.html'], ['out/dist/app.js', 'app.js']])
    // 最上層有檔案就不是包裝
    expect([...cleanSitePaths(['a.html', 'js/b.js']).values()]).toEqual(['a.html', 'js/b.js'])
  })

  it('入口：index.html 優先，越淺越前面', () => {
    expect(siteEntryCandidates(['about.html', 'docs/index.html', 'index.html', 'a.js'])).toEqual(['index.html', 'docs/index.html', 'about.html'])
    expect(siteEntryCandidates(['pages/b.html', 'main.html', 'a.htm'])).toEqual(['a.htm', 'main.html', 'pages/b.html'])
    expect(siteEntryCandidates(['a.js'])).toEqual([])
  })

  it('函式庫：看資料夾、檔名和大小', () => {
    expect(isSiteVendor('vendor/three.module.js', 10)).toBe(true)
    expect(isSiteVendor('js/react.min.js', 10)).toBe(true)
    expect(isSiteVendor('assets/index-abc.js', 400_000)).toBe(true)
    expect(isSiteVendor('src/app.js', 2000)).toBe(false)
    expect(isSiteVendor('img/big.png', 4_000_000)).toBe(false)
  })
})
