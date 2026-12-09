// 測試用的 EPUB（單元測試和桌面版 E2E 共用）：三章、目錄、樣式表（背景圖、字型、@import）、封面、章節之間的連結、
// XHTML 才有的自我結束標籤、不該執行的 <script>。
import { strToU8, zipSync } from 'fflate'

// 1x1 紅色 PNG
const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0))

const chapter = (title: string, body: string) => `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="zh-Hant" class="book">
<head><title/><link rel="stylesheet" type="text/css" href="../css/book.css"/><style>.own { color: rgb(4, 5, 6) }</style>
<script>document.title = 'ran'</script></head>
<body class="chapter"><h1 id="top">${title}</h1>${body}</body></html>`

const filler = Array.from({ length: 80 }, (_v, i) => `<p>第 ${i + 1} 段，湊長度用的文字。</p>`).join('')

export interface FixtureOptions {
  title?: string
  /** EPUB 2：只有 NCX，沒有 nav。 */
  ncxOnly?: boolean
  /** 加上 encryption.xml：`drm` 是真的加密，`font` 只是字型混淆。 */
  encryption?: 'drm' | 'font'
}

export function epubFiles(opts: FixtureOptions = {}): Record<string, Uint8Array> {
  const title = opts.title ?? '測試之書'
  const files: Record<string, string | Uint8Array> = {
    mimetype: 'application/epub+zip',
    'META-INF/container.xml': `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
    'OEBPS/content.opf': `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
  <dc:identifier id="id">urn:test:1</dc:identifier><dc:title>${title}</dc:title>
  <dc:creator>王小明</dc:creator><dc:creator>Jane Doe</dc:creator><dc:language>zh-Hant</dc:language>
  <meta name="cover" content="cover-img"/>
</metadata>
<manifest>
  ${opts.ncxOnly ? '' : '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>'}
  <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
  <item id="c1" href="text/ch%201.xhtml" media-type="application/xhtml+xml"/>
  <item id="c2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
  <item id="c3" href="text/ch3.xhtml" media-type="application/xhtml+xml"/>
  <item id="css" href="css/book.css" media-type="text/css"/>
  <item id="cover-img" href="img/cover.png" media-type="image/png"/>
</manifest>
<spine toc="ncx"><itemref idref="c1"/><itemref idref="c2"/><itemref idref="c3"/></spine>
</package>`,
    'OEBPS/nav.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>目錄</title></head><body>
<nav epub:type="landmarks"><ol><li><a href="text/ch2.xhtml">不是目錄</a></li></ol></nav>
<nav epub:type="toc"><ol>
  <li><a href="text/ch%201.xhtml">第一章　開始</a></li>
  <li><a href="text/ch2.xhtml">第二章　中間</a><ol><li><a href="text/ch2.xhtml#part">第二章的小節</a></li></ol></li>
  <li><a href="text/ch3.xhtml">第三章　結尾</a></li>
</ol></nav></body></html>`,
    'OEBPS/toc.ncx': `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><navMap>
  <navPoint id="n1"><navLabel><text>NCX 第一章</text></navLabel><content src="text/ch%201.xhtml"/></navPoint>
  <navPoint id="n2"><navLabel><text>NCX 第二章</text></navLabel><content src="text/ch2.xhtml"/>
    <navPoint id="n2a"><navLabel><text>NCX 小節</text></navLabel><content src="text/ch2.xhtml#part"/></navPoint></navPoint>
  <navPoint id="n3"><navLabel><text>NCX 第三章</text></navLabel><content src="text/ch3.xhtml"/></navPoint>
</navMap></ncx>`,
    'OEBPS/text/ch 1.xhtml': chapter(
      '開始',
      `<p id="first">第一章的內容。<a id="anchor"/>錨點後面的字還在。</p><div class="empty"/>
<p><img id="pic" src="../img/cover.png" alt="圖" onclick="alert(1)"/><img id="remote" src="https://example.com/x.png" alt=""/></p>
<p><a id="to-ch2" href="ch2.xhtml#part">跳到第二章的小節</a>　<a id="external" href="https://example.com/">外部連結</a></p><p id="prose">他寫了 onclick="x" 這幾個字</p>${filler}<p id="end">第一章結束</p>`,
    ),
    'OEBPS/text/ch2.xhtml': chapter('中間', `<p>第二章的內容。</p>${filler}<h2 id="part">第二章的小節</h2><p>小節的內容。</p>${filler}`),
    'OEBPS/text/ch3.xhtml': chapter('結尾', `<p>第三章的內容。</p><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="10" height="10"><image id="svg-img" width="10" height="10" xlink:href="../img/cover.png"/></svg>`),
    'OEBPS/css/book.css': `@import "more.css";
@font-face { font-family: "Book"; src: url(../fonts/book.woff2) }
h1 { color: rgb(1, 2, 3); background-image: url("../img/cover.png") }`,
    'OEBPS/css/more.css': `p { text-indent: 2em } .missing { background: url(nope.png) }`,
    'OEBPS/fonts/book.woff2': new Uint8Array([1, 2, 3, 4]),
    'OEBPS/img/cover.png': PNG,
  }
  if (opts.encryption) {
    const algorithm = opts.encryption === 'drm' ? 'http://www.w3.org/2001/04/xmlenc#aes128-cbc' : 'http://www.idpf.org/2008/embedding'
    const uri = opts.encryption === 'drm' ? 'OEBPS/text/ch2.xhtml' : 'OEBPS/fonts/book.woff2'
    files['META-INF/encryption.xml'] = `<?xml version="1.0"?><encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
<enc:EncryptedData><enc:EncryptionMethod Algorithm="${algorithm}"/><enc:CipherData><enc:CipherReference URI="${uri}"/></enc:CipherData></enc:EncryptedData></encryption>`
  }
  return Object.fromEntries(Object.entries(files).map(([name, v]) => [name, typeof v === 'string' ? strToU8(v) : v]))
}

export const epubBytes = (opts: FixtureOptions = {}): Uint8Array => zipSync(epubFiles(opts))
