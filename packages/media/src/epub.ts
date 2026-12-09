// EPUB：解開、讀書目資料（OPF）和目錄，把一章變成可以放進沙盒 iframe（`sandbox="allow-same-origin"`，不能跑腳本）的 HTML。
//
// - 整個檔案留在記憶體，要哪個檔才解哪個（一本書的圖片加起來可能上百 MB，不一次全解）。
// - 章節是 XHTML：用 XML 解析（HTML 解析器會把 `<title/>`、`<a id="x"/>` 這種自我結束的標籤讀錯），再搬進 HTML 文件序列化。
// - 章節裡的圖片換成 `blob:` 網址、樣式表整份貼進 `<style>`、字型換成 `data:`（App 的 CSP 的 font-src 沒有 blob:）。
//   章節自己另外帶一份 CSP（`default-src 'none'`）：書裡寫的外部圖片、樣式一律不連出去。
// - 有 DRM 的書（META-INF/encryption.xml 裡有字型混淆以外的加密）直接說打不開。
import { unzipSync } from 'fflate'

export interface EpubInfo {
  title: string
  author: string
  language: string
}

export interface EpubTocItem {
  label: string
  /** 指到哪個檔案（zip 裡的路徑）。 */
  path: string
  /** 檔案裡的哪個位置（`#id`），沒有就是開頭。 */
  fragment: string | null
  /** 第幾層（0 是最外層）。 */
  depth: number
}

export interface EpubChapter {
  /** 給 iframe 的 `srcdoc`。 */
  html: string
  /** 這一章的純文字（搜尋、問 AI 用）。 */
  text: string
  /** 不用了：收回這一章建的 `blob:` 網址。 */
  release(): void
}

export interface Epub {
  info: EpubInfo
  /** 依閱讀順序排的章節檔案（zip 裡的路徑）。 */
  spine: string[]
  toc: EpubTocItem[]
  cover(): { mime: string; data: Uint8Array } | null
  /** `css`：閱讀器自己的樣式（字體大小、配色），放在書的樣式後面。 */
  chapter(index: number, opts?: { css?: string }): EpubChapter
}

export type EpubErrorCode = 'not-epub' | 'encrypted' | 'broken'

export class EpubError extends Error {
  constructor(
    readonly code: EpubErrorCode,
    message?: string,
  ) {
    super(message ?? code)
    this.name = 'EpubError'
  }
}

const XHTML_NS = 'http://www.w3.org/1999/xhtml'
const XLINK_NS = 'http://www.w3.org/1999/xlink'
const OPS_NS = 'http://www.idpf.org/2007/ops'
/** 字型混淆（IDPF、Adobe）：不是 DRM，但混淆過的字型我們不解，當成沒有。 */
const FONT_OBFUSCATION = ['http://www.idpf.org/2008/embedding', 'http://ns.adobe.com/pdf/enc#RC']
/** 比這個大的內嵌字型不放（每一章都要整份轉成 data:，中日韓字型動輒十幾 MB）。 */
const MAX_FONT_BYTES = 1_500_000
const MAX_IMPORT_DEPTH = 4

export const CHAPTER_CSP = "default-src 'none'; img-src blob: data:; style-src 'unsafe-inline'; font-src data:; media-src blob:"

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp',
  ttf: 'font/ttf', otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2',
  css: 'text/css', xhtml: 'application/xhtml+xml', html: 'text/html', htm: 'text/html',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'video/mp4',
}
const extOf = (path: string) => /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase() ?? ''
const mimeOf = (path: string) => MIME[extOf(path)] ?? 'application/octet-stream'
const isFont = (path: string) => mimeOf(path).startsWith('font/')

/**
 * 相對於 `base`（一個檔案的路徑）解開 `href`：回傳 zip 裡的路徑和 `#` 後面的部分。
 * 外部網址（`http:`、`mailto:`、`data:`…）回傳 null。
 */
export function resolveEpubPath(base: string, href: string): { path: string; fragment: string | null } | null {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(href) || href.startsWith('//')) return null
  const hash = href.indexOf('#')
  const rawFragment = hash >= 0 ? href.slice(hash + 1) : null
  const rawPath = (hash >= 0 ? href.slice(0, hash) : href).replace(/\?.*$/, '')
  const decode = (s: string) => {
    try {
      return decodeURIComponent(s)
    } catch {
      return s
    }
  }
  const fragment = rawFragment ? decode(rawFragment) : null
  if (!rawPath) return { path: base, fragment }
  const parts = rawPath.startsWith('/') ? [] : base.split('/').slice(0, -1)
  for (const seg of rawPath.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') parts.pop()
    else parts.push(decode(seg))
  }
  return { path: parts.join('/'), fragment }
}

function decodeText(bytes: Uint8Array): string {
  const utf16 = bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))
  return new TextDecoder(utf16 ? (bytes[0] === 0xff ? 'utf-16le' : 'utf-16be') : 'utf-8').decode(bytes)
}

function parseXml(bytes: Uint8Array, type: DOMParserSupportedType = 'application/xml'): Document | null {
  const doc = new DOMParser().parseFromString(decodeText(bytes), type)
  return doc.getElementsByTagName('parsererror').length ? null : doc
}

/** 不管命名空間，用標籤名稱找（OPF、NCX 的前綴每本書寫法不一樣）。 */
const all = (root: Document | Element, name: string) => Array.from(root.getElementsByTagNameNS('*', name))
const kids = (el: Element, name: string) => Array.from(el.children).filter((c) => c.localName === name)
/** 換行、縮排收成一個空白（全形空白是內容，留著）。 */
const clean = (s: string | null | undefined) => (s ?? '').replace(/[ \t\r\n]+/g, ' ').trim()
const escapeAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

function toBase64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

interface ManifestItem {
  path: string
  type: string
  props: string[]
}

export function openEpub(data: Uint8Array): Epub {
  // 先只列檔名（filter 回傳 false 就不解壓）
  const names = new Map<string, string>()
  try {
    unzipSync(data, {
      filter: (f) => {
        names.set(f.name.toLowerCase(), f.name)
        return false
      },
    })
  } catch {
    throw new EpubError('not-epub')
  }
  const obfuscated = new Set<string>()
  const read = (path: string): Uint8Array | null => {
    const name = names.has(path.toLowerCase()) ? names.get(path.toLowerCase())! : null
    if (name === null || obfuscated.has(name)) return null
    try {
      return unzipSync(data, { filter: (f) => f.name === name })[name] ?? null
    } catch {
      return null
    }
  }

  const containerBytes = read('META-INF/container.xml')
  if (!containerBytes) throw new EpubError('not-epub')

  // DRM：encryption.xml 裡有字型混淆以外的演算法
  const encryption = read('META-INF/encryption.xml')
  if (encryption) {
    const doc = parseXml(encryption)
    for (const item of doc ? all(doc, 'EncryptedData') : []) {
      const algorithm = all(item, 'EncryptionMethod')[0]?.getAttribute('Algorithm') ?? ''
      const uri = all(item, 'CipherReference')[0]?.getAttribute('URI') ?? ''
      if (!FONT_OBFUSCATION.includes(algorithm)) throw new EpubError('encrypted')
      const target = resolveEpubPath('', uri)
      if (target) obfuscated.add(names.get(target.path.toLowerCase()) ?? target.path)
    }
  }

  const container = parseXml(containerBytes)
  const opfPath = container ? all(container, 'rootfile')[0]?.getAttribute('full-path') : null
  const opfBytes = opfPath ? read(opfPath) : null
  const opf = opfBytes ? parseXml(opfBytes) : null
  if (!opfPath || !opf) throw new EpubError('broken', '找不到書目資料（OPF）')

  const manifest = new Map<string, ManifestItem>()
  for (const item of all(opf, 'item')) {
    const id = item.getAttribute('id')
    const target = resolveEpubPath(opfPath, item.getAttribute('href') ?? '')
    if (!id || !target) continue
    manifest.set(id, { path: target.path, type: item.getAttribute('media-type') ?? '', props: (item.getAttribute('properties') ?? '').split(/\s+/).filter(Boolean) })
  }

  const spineEl = all(opf, 'spine')[0]
  const spine: string[] = []
  for (const ref of spineEl ? all(spineEl, 'itemref') : []) {
    const item = manifest.get(ref.getAttribute('idref') ?? '')
    if (item && names.has(item.path.toLowerCase()) && !spine.includes(item.path)) spine.push(item.path)
  }
  if (spine.length === 0) throw new EpubError('broken', '這本書沒有內容')

  const metadata = all(opf, 'metadata')[0] ?? opf.documentElement
  const info: EpubInfo = {
    title: clean(all(metadata, 'title')[0]?.textContent),
    author: all(metadata, 'creator').map((c) => clean(c.textContent)).filter(Boolean).join('、'),
    language: clean(all(metadata, 'language')[0]?.textContent),
  }

  // 目錄：EPUB 3 的 nav，沒有或是空的就用 EPUB 2 的 NCX
  let toc: EpubTocItem[] = []
  const nav = [...manifest.values()].find((i) => i.props.includes('nav'))
  if (nav) toc = parseNav(read(nav.path), nav.path)
  if (toc.length === 0) {
    const ncx = manifest.get(spineEl?.getAttribute('toc') ?? '') ?? [...manifest.values()].find((i) => i.type === 'application/x-dtbncx+xml')
    if (ncx) toc = parseNcx(read(ncx.path), ncx.path)
  }
  toc = toc.filter((i) => spine.includes(i.path))

  const coverItem =
    [...manifest.values()].find((i) => i.props.includes('cover-image')) ??
    manifest.get(all(metadata, 'meta').find((m) => m.getAttribute('name') === 'cover')?.getAttribute('content') ?? '')

  return {
    info,
    spine,
    toc,
    cover() {
      if (!coverItem || !(coverItem.type.startsWith('image/') || mimeOf(coverItem.path).startsWith('image/'))) return null
      const bytes = read(coverItem.path)
      return bytes ? { mime: coverItem.type.startsWith('image/') ? coverItem.type : mimeOf(coverItem.path), data: bytes } : null
    },
    chapter(index, opts = {}) {
      const path = spine[index]
      const bytes = path !== undefined ? read(path) : null
      if (path === undefined || !bytes) throw new EpubError('broken', `讀不到第 ${index + 1} 章`)
      return buildChapter(path, bytes, read, opts.css ?? '')
    },
  }
}

function parseNav(bytes: Uint8Array | null, navPath: string): EpubTocItem[] {
  const doc = bytes ? (parseXml(bytes, 'application/xhtml+xml') ?? new DOMParser().parseFromString(decodeText(bytes), 'text/html')) : null
  if (!doc) return []
  const navs = all(doc, 'nav')
  const nav = navs.find((n) => (n.getAttributeNS(OPS_NS, 'type') ?? n.getAttribute('epub:type') ?? '').split(/\s+/).includes('toc')) ?? navs[0]
  const out: EpubTocItem[] = []
  const walk = (list: Element, depth: number) => {
    for (const li of kids(list, 'li')) {
      const a = kids(li, 'a')[0]
      const target = a ? resolveEpubPath(navPath, a.getAttribute('href') ?? '') : null
      const label = clean(a?.textContent)
      if (target && label) out.push({ label, path: target.path, fragment: target.fragment, depth })
      for (const sub of kids(li, 'ol')) walk(sub, depth + 1)
    }
  }
  for (const ol of nav ? kids(nav, 'ol') : []) walk(ol, 0)
  return out
}

function parseNcx(bytes: Uint8Array | null, ncxPath: string): EpubTocItem[] {
  const doc = bytes ? parseXml(bytes) : null
  const map = doc ? all(doc, 'navMap')[0] : null
  const out: EpubTocItem[] = []
  const walk = (parent: Element, depth: number) => {
    for (const point of kids(parent, 'navPoint')) {
      const labelEl = kids(point, 'navLabel')[0]
      const label = clean(labelEl ? all(labelEl, 'text')[0]?.textContent : '')
      const target = resolveEpubPath(ncxPath, kids(point, 'content')[0]?.getAttribute('src') ?? '')
      if (target && label) out.push({ label, path: target.path, fragment: target.fragment, depth })
      walk(point, depth + 1)
    }
  }
  if (map) walk(map, 0)
  return out
}

/**
 * 解析之前先把標籤裡的 on* 屬性拿掉。腳本本來就跑不了（沙盒、CSP），但瀏覽器解析到這種屬性時會試著編譯它，
 * 被 CSP 擋下後在 console 留一筆違規；只動標籤裡面，正文的字不會被改到。
 */
function stripHandlers(markup: string): string {
  if (!/\son[A-Za-z]+\s*=/.test(markup)) return markup
  return markup.replace(/<[A-Za-z][^<>"']*(?:(?:"[^"]*"|'[^']*')[^<>"']*)*>/g, (tag) => tag.replace(/\s+on[A-Za-z]+\s*=\s*(?:"[^"]*"|'[^']*')/g, ''))
}

function buildChapter(path: string, bytes: Uint8Array, read: (path: string) => Uint8Array | null, readerCss: string): EpubChapter {
  // XHTML 照 XML 解析；格式不對（或根本沒宣告 XHTML 的命名空間）才退回 HTML 解析
  const markup = stripHandlers(decodeText(bytes))
  const parser = new DOMParser()
  let src = parser.parseFromString(markup, 'application/xhtml+xml')
  if (src.getElementsByTagName('parsererror').length || src.documentElement.namespaceURI !== XHTML_NS || !src.body) src = parser.parseFromString(markup, 'text/html')

  const urls = new Map<string, string>()
  const fonts = new Map<string, string>()
  /** zip 裡的檔案 → 這一章能用的網址；讀不到就是空的 `data:`。 */
  const urlFor = (target: string): string => {
    if (isFont(target)) {
      let font = fonts.get(target)
      if (font === undefined) {
        const data = read(target)
        font = data && data.length <= MAX_FONT_BYTES ? `data:${mimeOf(target)};base64,${toBase64(data)}` : 'data:,'
        fonts.set(target, font)
      }
      return font
    }
    let url = urls.get(target)
    if (url === undefined) {
      const data = read(target)
      url = data ? URL.createObjectURL(new Blob([data as BlobPart], { type: mimeOf(target) })) : 'data:,'
      urls.set(target, url)
    }
    return url
  }
  const resolveUrl = (base: string, href: string): string => {
    const raw = href.trim()
    if (/^data:/i.test(raw)) return raw
    const target = resolveEpubPath(base, raw)
    return target ? urlFor(target.path) : 'data:,'
  }
  const rewriteCss = (css: string, base: string, depth = 0): string =>
    css
      .replace(/@import\s+(?:url\(\s*)?(['"]?)([^'")\s;]+)\1\s*\)?[^;]*;/gi, (_m, _q, href: string) => {
        const target = resolveEpubPath(base, href)
        const data = target && depth < MAX_IMPORT_DEPTH ? read(target.path) : null
        return data && target ? rewriteCss(decodeText(data), target.path, depth + 1) : ''
      })
      .replace(/url\(\s*(['"]?)([^'")]*)\1\s*\)/gi, (_m, _q, href: string) => `url("${resolveUrl(base, href)}")`)

  // 書的樣式：<link rel="stylesheet"> 和 <style>，照原本的順序
  const styles: string[] = []
  for (const el of Array.from(src.querySelectorAll('link, style'))) {
    if (el.localName === 'style') styles.push(rewriteCss(el.textContent ?? '', path))
    else if ((el.getAttribute('rel') ?? '').toLowerCase().split(/\s+/).includes('stylesheet')) {
      const target = resolveEpubPath(path, el.getAttribute('href') ?? '')
      const data = target ? read(target.path) : null
      if (data && target) styles.push(rewriteCss(decodeText(data), target.path))
    }
  }

  // 漏網的 on* 屬性（stripHandlers 只認寫法正常的標籤）
  for (const el of [src.body, ...Array.from(src.body.querySelectorAll('*'))]) {
    for (const attr of Array.from(el.attributes)) if (/^on/i.test(attr.name)) el.removeAttribute(attr.name)
  }
  const out = document.implementation.createHTMLDocument('')
  const body = out.importNode(src.body, true)
  for (const el of Array.from(body.querySelectorAll('script, iframe, frame, object, embed, base, meta, link, style, source'))) el.remove()
  for (const el of [body, ...Array.from(body.querySelectorAll('*'))]) {
    if (el.localName === 'img') {
      el.removeAttribute('srcset')
      const srcAttr = el.getAttribute('src')
      if (srcAttr !== null) el.setAttribute('src', resolveUrl(path, srcAttr))
    } else if (el.localName === 'image') {
      // SVG 裡的圖（封面頁常見）：href 或 xlink:href
      const href = el.getAttribute('href') ?? el.getAttributeNS(XLINK_NS, 'href')
      if (href !== null) {
        el.removeAttributeNS(XLINK_NS, 'href')
        el.setAttribute('href', resolveUrl(path, href))
      }
    }
    const style = el.getAttribute('style')
    if (style && /url\(/i.test(style)) el.setAttribute('style', rewriteCss(style, path))
  }

  const root = src.documentElement
  const rootAttrs = ['lang', 'dir', 'class']
    .map((name) => [name, root.getAttribute(name) ?? (name === 'lang' ? root.getAttribute('xml:lang') : null)] as const)
    .filter((a): a is readonly [string, string] => a[1] !== null)
    .map(([name, value]) => ` ${name}="${escapeAttr(value)}"`)
    .join('')
  const styleTag = (css: string) => `<style>${css.replace(/<\/style/gi, '<\\/style')}</style>`
  const html =
    `<!doctype html><html${rootAttrs}><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${CHAPTER_CSP}">` +
    styles.map(styleTag).join('') +
    (readerCss ? styleTag(readerCss) : '') +
    `</head>${body.outerHTML}</html>`

  return {
    html,
    text: clean(body.textContent),
    release() {
      for (const url of urls.values()) if (url.startsWith('blob:')) URL.revokeObjectURL(url)
      urls.clear()
    },
  }
}
