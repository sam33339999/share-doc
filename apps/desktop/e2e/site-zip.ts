// 測試用的一包網頁（上傳到 HTML 頁面）：外面多包一層資料夾、兩個 HTML、樣式、ES module、圖片、fetch 讀的 JSON。
import { strToU8, zipSync } from 'fflate'

// 1x1 紅色 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64')

export const SITE_FILES: Record<string, Uint8Array> = {
  'my-site/index.html': strToU8(`<!doctype html>
<html><head><link rel="stylesheet" href="css/site.css"></head>
<body><h1 id="t">等 JS</h1><p id="d"></p><p id="img"></p>
<img id="logo" src="/img/dot.png">
<a id="go" href="pages/about.html#sec">關於</a>
<script type="module" src="./js/app.js"></script></body></html>`),
  'my-site/pages/about.html': strToU8(`<h1 id="about">關於</h1><a id="home" href="../index.html">回首頁</a><div id="sec">段落</div>`),
  'my-site/css/site.css': strToU8(`body { background-image: url(../img/dot.png) } h1 { color: rgb(1, 2, 3) }`),
  'my-site/js/app.js': strToU8(`import { name } from './lib/name.js'
const data = await (await fetch('data/info.json')).json()
document.getElementById('t').textContent = 'hello ' + name
document.getElementById('d').textContent = data.msg + ' ' + getComputedStyle(document.body).backgroundImage.slice(0, 9)
const img = new Image()
img.onload = () => { document.getElementById('img').textContent = 'img ' + img.naturalWidth }
img.src = 'img/dot.png'
`),
  'my-site/js/lib/name.js': strToU8(`export const name = 'bundle'`),
  'my-site/data/info.json': strToU8(`{"msg":"fetched"}`),
  'my-site/img/dot.png': PNG,
  '__MACOSX/my-site/._index.html': strToU8('junk'),
}

export const siteZip = () => ({ name: 'my-site.zip', mimeType: 'application/zip', buffer: Buffer.from(zipSync(SITE_FILES)) })
