/// <reference path="./vite-env.d.ts" />
// PDF：用 pdf.js 打開、讀書目資料和目錄、把一頁畫到 canvas 並疊上可以選取的文字圖層。
//
// - 解析在 worker 裡（`pdf.worker`，跟 App 同一個來源的檔案），畫在主執行緒的 canvas。
// - 中日韓的 PDF 常常不內嵌字元對照表（CMap）、標準字型：這些檔案由 App 提供（`assetsUrl`，桌面版建置時複製到 `pdfjs/`），
//   由主執行緒讀（`useWorkerFetch: false`：桌面版是 `file://`，worker 裡的 fetch 讀不到）。
// - PDF 裡的 JavaScript 不會執行（沒有啟用 pdf.js 的 scripting），表單（XFA）也不畫。
// - 掃描版的 PDF 沒有文字：`text()` 是空的，文字圖層也是空的。
import { getDocument, GlobalWorkerOptions, InvalidPDFException, PasswordException, TextLayer, type PDFDocumentProxy } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

export interface PdfInfo {
  title: string
  author: string
}

export interface PdfTocItem {
  label: string
  /** 第幾頁（從 0 算）。 */
  page: number
  depth: number
}

export interface PdfPageRender {
  /** 畫完（或被取消）。 */
  done: Promise<void>
  cancel(): void
}

export interface Pdf {
  info: PdfInfo
  pages: number
  toc(): Promise<PdfTocItem[]>
  /** 這一頁在縮放 1 的大小（CSS px）。 */
  size(page: number): Promise<{ width: number; height: number }>
  /** 把這一頁畫進 `host`（清掉裡面原本的東西）：一個 canvas 加一層文字。`host` 的大小由呼叫的人照 `size × scale` 設好。 */
  render(page: number, host: HTMLElement, scale: number): PdfPageRender
  /** 這一頁的文字（掃描版是空字串）。 */
  text(page: number): Promise<string>
  /** 第一頁縮成封面（寬 `width` px 的 JPEG）。 */
  cover(width: number): Promise<Blob | null>
  close(): void
}

export type PdfErrorCode = 'not-pdf' | 'password' | 'broken'

export class PdfError extends Error {
  constructor(
    readonly code: PdfErrorCode,
    message?: string,
  ) {
    super(message ?? code)
    this.name = 'PdfError'
  }
}

/** 檔案開頭有沒有 `%PDF-`（規格允許前面有一點雜訊）。 */
export function looksLikePdf(data: Uint8Array): boolean {
  const head = String.fromCharCode(...data.subarray(0, 1024))
  return head.includes('%PDF-')
}

/** 文字圖層的樣式（pdf.js 的 `pdf_viewer.css` 裡跟文字圖層有關的部分）。放進頁面一次就好。 */
export const PDF_LAYER_CSS = `
.sd-pdf-page{position:relative;overflow:hidden;--user-unit:1;--total-scale-factor:calc(var(--scale-factor) * var(--user-unit));--scale-round-x:1px;--scale-round-y:1px}
.sd-pdf-page>canvas{position:absolute;inset:0;width:100%;height:100%;display:block}
.sd-pdf-page .textLayer{color-scheme:only light;position:absolute;text-align:initial;inset:0;overflow:clip;opacity:1;line-height:1;letter-spacing:normal;word-spacing:normal;text-size-adjust:none;forced-color-adjust:none;transform-origin:0 0;z-index:0;--min-font-size:1;--text-scale-factor:calc(var(--total-scale-factor) * var(--min-font-size));--min-font-size-inv:calc(1 / var(--min-font-size))}
.sd-pdf-page .textLayer :is(span,br){color:transparent;position:absolute;white-space:pre;cursor:text;transform-origin:0% 0%;user-select:text}
.sd-pdf-page .textLayer>:not(.markedContent),.sd-pdf-page .textLayer .markedContent span:not(.markedContent){z-index:1;--font-height:0;font-size:calc(var(--text-scale-factor) * var(--font-height));--scale-x:1;--rotate:0deg;transform:rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv))}
.sd-pdf-page .textLayer .markedContent{display:contents}
.sd-pdf-page .textLayer span[role="img"]{user-select:none;cursor:default}
.sd-pdf-page .textLayer ::selection{background:rgba(0 0 255 / 0.25);background:color-mix(in srgb,AccentColor,transparent 50%);color:transparent}
.sd-pdf-page .textLayer br::selection{background:transparent}
`

const MAX_PIXEL_RATIO = 2

/**
 * 打開一份 PDF。`data` 會交給 pdf.js（之後不能再用，要留著的話先複製一份）。
 * `assetsUrl`：pdf.js 附的 `cmaps/`、`standard_fonts/`、`wasm/`、`iccs/` 放在哪（結尾要有 `/`）；沒給的話缺字元對照表的 PDF 會是亂碼。
 */
export async function openPdf(data: Uint8Array, opts: { assetsUrl?: string } = {}): Promise<Pdf> {
  GlobalWorkerOptions.workerSrc ||= workerUrl
  const base = opts.assetsUrl
  let doc: PDFDocumentProxy
  try {
    doc = await getDocument({
      data,
      ...(base ? { cMapUrl: `${base}cmaps/`, cMapPacked: true, standardFontDataUrl: `${base}standard_fonts/`, wasmUrl: `${base}wasm/`, iccUrl: `${base}iccs/` } : {}),
      useWorkerFetch: false,
      enableXfa: false,
    }).promise
  } catch (e) {
    if (e instanceof PasswordException) throw new PdfError('password')
    if (e instanceof InvalidPDFException) throw new PdfError('not-pdf')
    throw new PdfError('broken', String(e))
  }

  let info: PdfInfo = { title: '', author: '' }
  try {
    const meta = (await doc.getMetadata()).info as { Title?: unknown; Author?: unknown }
    const str = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '')
    info = { title: str(meta.Title), author: str(meta.Author) }
  } catch {
    /* 書目資料讀不到不影響閱讀 */
  }

  const pageOf = async (dest: unknown): Promise<number | null> => {
    try {
      const explicit = typeof dest === 'string' ? await doc.getDestination(dest) : dest
      const target = Array.isArray(explicit) ? (explicit[0] as unknown) : null
      if (typeof target === 'number') return target
      if (target && typeof target === 'object') return await doc.getPageIndex(target as Parameters<PDFDocumentProxy['getPageIndex']>[0])
    } catch {
      /* 壞掉的目錄項目：略過 */
    }
    return null
  }

  return {
    info,
    pages: doc.numPages,
    async toc() {
      const out: PdfTocItem[] = []
      type Node = { title: string; dest: string | unknown[] | null; items?: Node[] }
      const walk = async (nodes: Node[], depth: number) => {
        for (const node of nodes) {
          const page = await pageOf(node.dest)
          const label = (node.title ?? '').replace(/\s+/g, ' ').trim()
          if (page !== null && page >= 0 && page < doc.numPages && label) out.push({ label, page, depth })
          if (node.items?.length) await walk(node.items, depth + 1)
        }
      }
      try {
        await walk(((await doc.getOutline()) ?? []) as Node[], 0)
      } catch {
        /* 沒有目錄 */
      }
      return out
    },
    async size(page) {
      const v = (await doc.getPage(page + 1)).getViewport({ scale: 1 })
      return { width: v.width, height: v.height }
    },
    render(page, host, scale) {
      let cancelled = false
      let cancelWork: (() => void) | null = null
      const done = (async () => {
        const p = await doc.getPage(page + 1)
        if (cancelled) return
        const viewport = p.getViewport({ scale })
        const ratio = Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO)
        const canvas = document.createElement('canvas')
        canvas.width = Math.floor(viewport.width * ratio)
        canvas.height = Math.floor(viewport.height * ratio)
        const layer = document.createElement('div')
        layer.className = 'textLayer'
        const task = p.render({ canvas, viewport, ...(ratio !== 1 ? { transform: [ratio, 0, 0, ratio, 0, 0] } : {}) })
        const text = new TextLayer({ textContentSource: p.streamTextContent(), container: layer, viewport })
        cancelWork = () => {
          task.cancel()
          text.cancel()
        }
        await task.promise
        if (cancelled) return
        host.classList.add('sd-pdf-page')
        host.style.setProperty('--scale-factor', String(scale))
        host.replaceChildren(canvas, layer)
        await text.render()
      })().catch((e) => {
        if (!cancelled) throw e
      })
      return {
        done,
        cancel() {
          cancelled = true
          cancelWork?.()
        },
      }
    },
    async text(page) {
      const content = await (await doc.getPage(page + 1)).getTextContent()
      return content.items
        .map((item) => ('str' in item ? item.str + (item.hasEOL ? '\n' : '') : ''))
        .join('')
        .trim()
    },
    async cover(width) {
      try {
        const p = await doc.getPage(1)
        const viewport = p.getViewport({ scale: width / p.getViewport({ scale: 1 }).width })
        const canvas = document.createElement('canvas')
        canvas.width = Math.floor(viewport.width)
        canvas.height = Math.floor(viewport.height)
        await p.render({ canvas, viewport, background: '#fff' }).promise
        return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.82))
      } catch {
        return null
      }
    },
    close() {
      void doc.loadingTask.destroy()
    },
  }
}
