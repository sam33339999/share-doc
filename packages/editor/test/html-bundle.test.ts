import { afterEach, describe, expect, it } from 'vitest'
import { assetPlaceholder, isBundlePage, prepareBundle, renderBundlePage, rewriteCss, rewriteJs, type BundleFile } from '../src/html-bundle'
import { SANDBOX_FLAGS, SANDBOX_NAVIGATE, SANDBOX_READY, SANDBOX_RENDER, sandboxShell } from '../src/html-sandbox'

const enc = new TextEncoder()
const file = (text: string, mime: string): BundleFile => ({ mime, data: enc.encode(text) })
// 1x1 紅色 PNG
const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0))

describe('改寫 CSS、JS 裡的路徑', () => {
  const resolve = (ref: string) => (ref.startsWith('http') ? null : `<${ref}>`)

  it('CSS：url() 和 @import，外部網址不動', () => {
    expect(rewriteCss(`@import "base.css"; a{background:url(img/a.png)} b{background:url('b.png')} c{background:url("https://x/y.png")}`, resolve)).toBe(
      `@import "<base.css>"; a{background:url("<img/a.png>")} b{background:url("<b.png>")} c{background:url("https://x/y.png")}`,
    )
  })

  it('JS：靜態、動態 import 和 import.meta.url；套件名稱和對不到的不動', () => {
    const mod = (ref: string) => (ref.includes('missing') ? null : `M:${ref}`)
    const js = `import a from './a.js';import"./b.js";export*from"../c.js";import React from 'react';const d=await import('./d.js');import x from './missing.js';const u=new URL('./t.png', import.meta.url)`
    expect(rewriteJs(js, mod, resolve)).toBe(
      `import a from "M:./a.js";import"M:./b.js";export*from"M:../c.js";import React from 'react';const d=await import("M:./d.js");import x from './missing.js';const u=new URL("<./t.png>")`,
    )
  })
})

describe('一包檔案', () => {
  const files = new Map<string, BundleFile>([
    ['css/site.css', file(`body{background:url(../img/dot.png)}`, 'text/css')],
    ['img/dot.png', { mime: 'image/png', data: PNG }],
    ['js/app.js', file(`import { n } from './lib/n.js'\nexport const v = n + 1`, 'text/javascript')],
    ['js/lib/n.js', file(`export const n = 41`, 'text/javascript')],
    ['about.html', file(`<a id="back" href="index.html">back</a>`, 'text/html')],
  ])

  it('被引用的檔案排在前面；沒有要改的檔案保持原本的位元組', () => {
    const b = prepareBundle(files, 'index.html')
    const order = b.assets.map((a) => [...b.keys].find(([, k]) => k === a.key)![0])
    expect(order.indexOf('img/dot.png')).toBeLessThan(order.indexOf('css/site.css'))
    const css = b.assets.find((a) => a.key === b.keys.get('css/site.css'))!
    expect(css.data).toBe(`body{background:url("${assetPlaceholder(b.keys.get('img/dot.png')!)}")}`)
    expect(b.assets.find((a) => a.key === b.keys.get('js/lib/n.js'))!.data).toBeInstanceOf(Uint8Array)
    expect(b.assets.find((a) => a.key === b.keys.get('js/app.js'))!.data).toContain(`from "sd-bundle/js/lib/n.js"`)
    expect(isBundlePage(b, 'index.html')).toBe(true)
    expect(isBundlePage(b, 'about.html')).toBe(true)
    expect(isBundlePage(b, 'js/app.js')).toBe(false)
  })

  it('HTML：屬性換成佔位字串，/ 開頭的路徑從入口的資料夾找，頁面的 import map 併進來', () => {
    const b = prepareBundle(new Map([['dist/assets/a.js', file('1', 'text/javascript')], ['dist/logo.png', { mime: 'image/png', data: PNG }]]), 'dist/index.html')
    const { html } = renderBundlePage(
      b,
      'dist/index.html',
      `<!doctype html><html><head><base href="/x/"><script type="importmap">{"imports":{"lib":"./assets/a.js","cdn":"https://cdn/x.js"}}</script>
<script type="module" src="/assets/a.js" integrity="sha256-x" crossorigin></script></head><body><img src="logo.png" srcset="logo.png 1x, logo.png 2x"><img src="https://x/y.png"></body></html>`,
    )
    const js = assetPlaceholder(b.keys.get('dist/assets/a.js')!)
    const png = assetPlaceholder(b.keys.get('dist/logo.png')!)
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true)
    expect(html).toContain(`<script type="module" src="${js}"></script>`)
    expect(html).toContain(`<img src="${png}" srcset="${png} 1x, ${png} 2x">`)
    expect(html).toContain(`<img src="https://x/y.png">`)
    expect(html).not.toContain('<base')
    const map = JSON.parse(/<script type="importmap">(.*?)<\/script>/s.exec(html)![1]!) as { imports: Record<string, string> }
    expect(map.imports).toEqual({ 'sd-bundle/dist/assets/a.js': js, lib: js, cdn: 'https://cdn/x.js' })
    expect(html.match(/type="importmap"/g)).toHaveLength(1)
  })

  describe('在沙盒裡真的跑', () => {
    let frame: HTMLIFrameElement | null = null
    afterEach(() => frame?.remove())

    /** 把一頁放進沙盒，等頁面用 postMessage 回報結果。 */
    function run(page: string, html: string, until: (data: { type?: string }) => boolean): Promise<Record<string, unknown>> {
      const bundle = prepareBundle(files, 'index.html')
      const render = renderBundlePage(bundle, page, html)
      frame = document.createElement('iframe')
      frame.setAttribute('sandbox', SANDBOX_FLAGS)
      frame.srcdoc = sandboxShell('offline')
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('沙盒沒有回報')), 5000)
        const onMessage = (e: MessageEvent) => {
          if (e.source !== frame?.contentWindow) return
          const data = e.data as { type?: string }
          if (data.type === SANDBOX_READY) frame!.contentWindow!.postMessage({ type: SANDBOX_RENDER, html: render.html, assets: render.assets }, '*')
          else if (until(data)) {
            clearTimeout(timer)
            removeEventListener('message', onMessage)
            resolve(data as Record<string, unknown>)
          }
        }
        addEventListener('message', onMessage)
        document.body.append(frame!)
      })
    }

    it('樣式、圖片、ES module、fetch、執行時設定的 src 都載得到這包裡的檔案', async () => {
      const got = await run(
        'index.html',
        `<!doctype html><html><head><link rel="stylesheet" href="css/site.css"></head><body><img id="a" src="img/dot.png">
<script type="module">
import { v } from './js/app.js'
const loaded = (img) => new Promise((ok) => { if (img.complete && img.naturalWidth) ok(true); img.onload = () => ok(true); img.onerror = () => ok(false) })
const b = new Image(); b.src = './img/dot.png'
const c = document.createElement('img'); c.setAttribute('src', '/img/dot.png')
const text = await (await fetch('about.html')).text()
const lazy = await import('./js/lib/n.js')
parent.postMessage({
  type: 'result', v, n: lazy.n, text,
  bg: getComputedStyle(document.body).backgroundImage.startsWith('url("blob:'),
  images: [await loaded(document.getElementById('a')), await loaded(b), await loaded(c)],
}, '*')
</script></body></html>`,
        (d) => d.type === 'result',
      )
      expect(got).toMatchObject({ v: 42, n: 41, text: `<a id="back" href="index.html">back</a>`, bg: true, images: [true, true, true] })
    })

    it('點連到這包裡另一頁的連結：請 App 換頁', async () => {
      const html = new TextDecoder().decode(files.get('about.html')!.data) + `<script>document.getElementById('back').click()</script>`
      const got = await run('about.html', html, (d) => d.type === SANDBOX_NAVIGATE)
      expect(got).toMatchObject({ path: 'index.html', hash: '' })
    })
  })
})
