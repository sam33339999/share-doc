// Mermaid 圖表渲染。UI 只依賴 DiagramRenderer 介面；目前的實作是 pele。
// pele 很年輕（2026-10 才開始發版），所以版本固定，並且包在這層介面後面，必要時可以換成 mermaid.js。
// pele 很大（主 bundle 的 1/4），第一次遇到 Mermaid 區塊才載入；載入前回傳 loading，載完透過 lazy.ts 通知重畫。
import { notifyLazyLoaded } from './lazy'

type Pele = typeof import('pele')

export type DiagramResult =
  | { ok: true; svg: string; width: number; height: number }
  | { ok: false; message: string; line?: number; loading?: boolean }

let pele: Pele | null = null
let loading: Promise<void> | null = null

/** 載入圖表引擎（已經在載或載好就直接回傳同一個 promise）。 */
export function loadDiagramEngine(): Promise<void> {
  loading ??= import('pele').then(
    (m) => {
      pele = m
      notifyLazyLoaded()
    },
    (e) => {
      loading = null // 下次再試（例如離線時 chunk 載入失敗）
      throw e
    },
  )
  return loading
}

export interface DiagramRenderer {
  render(source: string): DiagramResult
}

const LIMIT = 50_000 // 原始碼長度上限（字元）

export function createPeleRenderer(cacheSize = 64): DiagramRenderer {
  const cache = new Map<string, DiagramResult>()
  return {
    render(source) {
      if (!pele) {
        loadDiagramEngine().catch((e) => console.warn('[diagram] 無法載入 pele', e))
        return { ok: false, message: '', loading: true }
      }
      const { render, PeleError } = pele
      const hit = cache.get(source)
      if (hit) {
        // LRU：移到最後
        cache.delete(source)
        cache.set(source, hit)
        return hit
      }
      let result: DiagramResult
      try {
        const r = render(source, { limit: LIMIT, responsive: true, links: false, images: false })
        result = { ok: true, svg: r.svg, width: r.width, height: r.height }
      } catch (e) {
        if (e instanceof PeleError) result = { ok: false, message: e.message, line: e.line || undefined }
        else result = { ok: false, message: String(e) }
      }
      cache.set(source, result)
      if (cache.size > cacheSize) cache.delete(cache.keys().next().value!)
      return result
    },
  }
}

export const defaultDiagramRenderer = createPeleRenderer()
