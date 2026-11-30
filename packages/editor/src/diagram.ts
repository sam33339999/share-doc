// Mermaid 圖表渲染。UI 只依賴 DiagramRenderer 介面；目前的實作是 pele。
// pele 很年輕（2026-10 才開始發版），所以版本固定，並且包在這層介面後面，必要時可以換成 mermaid.js。
import { PeleError, render } from 'pele'

export type DiagramResult =
  | { ok: true; svg: string; width: number; height: number }
  | { ok: false; message: string; line?: number }

export interface DiagramRenderer {
  render(source: string): DiagramResult
}

const LIMIT = 50_000 // 原始碼長度上限（字元）

export function createPeleRenderer(cacheSize = 64): DiagramRenderer {
  const cache = new Map<string, DiagramResult>()
  return {
    render(source) {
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
