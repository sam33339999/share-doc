import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { lazyVersion, onLazyLoaded } from './lazy'
import type { DiagramRenderer } from './diagram'
import { createPreviewMount, renderMarkdown, type MountOptions, type PreviewMount } from './render'

export interface MarkdownPreviewProps extends MountOptions {
  text: string
  diagrams?: DiagramRenderer
  className?: string
}

/**
 * 預覽模式：整篇渲染成 HTML，含版面容器、Mermaid、圖片和 GIF、嵌入的頁面。給了 onResizeRow、onResizeImage 才能拖曳調整並排的欄寬、
 * 圖片的大小，其他都是唯讀。
 */
export function MarkdownPreview({ text, diagrams, className, mountMedia, mountEmbed, onOpenLink, onResizeRow, onResizeImage }: MarkdownPreviewProps) {
  const ref = useRef<HTMLDivElement>(null)
  const opts = useRef<MountOptions>({})
  opts.current = { mountMedia, onOpenLink, onResizeRow, onResizeImage }
  const resizable = !!onResizeRow
  const imagesResizable = !!onResizeImage
  // 程式碼的語言、圖表引擎載完後要重畫一次
  const lazy = useSyncExternalStore(onLazyLoaded, lazyVersion)
  const html = useMemo(() => renderMarkdown(text, diagrams), [text, diagrams, lazy])
  const latest = useRef(html)
  latest.current = html
  const mount = useRef<PreviewMount | null>(null)
  useEffect(() => {
    if (!ref.current) return
    const m = createPreviewMount(ref.current, {
      mountMedia,
      mountEmbed,
      onOpenLink: (t, k, from) => opts.current.onOpenLink?.(t, k, from),
      onResizeRow: resizable ? (line, ratios) => opts.current.onResizeRow?.(line, ratios) : undefined,
      onResizeImage: imagesResizable ? (line, src, nth, width) => opts.current.onResizeImage?.(line, src, nth, width) : undefined,
    })
    m.update(latest.current)
    mount.current = m
    return () => {
      mount.current = null
      m.destroy()
    }
  }, [mountMedia, mountEmbed, resizable, imagesResizable])
  // 打字時只更新有變的區塊（整片重畫會讓預覽一直閃、圖片重新載入）
  useEffect(() => mount.current?.update(html), [html])
  return <div ref={ref} className={`sd-preview sd-reading ${className ?? ''}`} data-region="preview" data-testid="markdown-preview" />
}
