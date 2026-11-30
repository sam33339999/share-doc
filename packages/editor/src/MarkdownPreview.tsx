import { useEffect, useRef } from 'react'
import type { DiagramRenderer } from './diagram'
import { mountRendered, renderMarkdown, type MountOptions } from './render'

export interface MarkdownPreviewProps extends MountOptions {
  text: string
  diagrams?: DiagramRenderer
  className?: string
}

/** 預覽模式：整篇渲染成 HTML（唯讀），含版面容器、Mermaid、圖片和 GIF。 */
export function MarkdownPreview({ text, diagrams, className, mountMedia, onOpenLink }: MarkdownPreviewProps) {
  const ref = useRef<HTMLDivElement>(null)
  const opts = useRef<MountOptions>({})
  opts.current = { mountMedia, onOpenLink }
  useEffect(() => {
    if (!ref.current) return
    return mountRendered(ref.current, renderMarkdown(text, diagrams), {
      mountMedia: opts.current.mountMedia,
      onOpenLink: (t, k) => opts.current.onOpenLink?.(t, k),
    })
  }, [text, diagrams])
  return <div ref={ref} className={`sd-preview sd-reading ${className ?? ''}`} data-region="preview" data-testid="markdown-preview" />
}
