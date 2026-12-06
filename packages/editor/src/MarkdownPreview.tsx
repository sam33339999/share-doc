import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { lazyVersion, onLazyLoaded } from './lazy'
import { attachCodeActions, type CodeAction } from './code-actions'
import type { DiagramRenderer } from './diagram'
import { createPreviewMount, renderMarkdown, type MountOptions, type PreviewMount } from './render'

export interface MarkdownPreviewProps extends MountOptions {
  text: string
  diagrams?: DiagramRenderer
  className?: string
  /** 嵌入在別的頁面裡（`![[筆記]]`）：不是頁面本身的預覽，換一個 testid、不標 data-region。 */
  embedded?: boolean
  /** 有留言的行（原文的行號，從 0 起算）：所在的區塊標上 `sd-commented`（左邊的色條）。 */
  commentLines?: number[]
  /** 每個程式碼區塊、Mermaid 圖表右上角的按鈕（複製、插入…）；要給固定的陣列（換了會整排重做）。 */
  codeActions?: CodeAction[]
}

/**
 * 預覽模式：整篇渲染成 HTML，含版面容器、Mermaid、圖片和 GIF、嵌入的頁面。給了 onResizeRow、onResizeImage、onResizeEmbed 才能拖曳調整
 * 並排的欄寬、圖片的大小、嵌入頁面的高度，其他都是唯讀。
 */
export function MarkdownPreview({
  text, diagrams, className, embedded, commentLines, mountMedia, mountEmbed, embedResizeLabels, imageResizeLabels, onOpenLink, onResizeRow, onResizeImage, onResizeEmbed, codeActions,
}: MarkdownPreviewProps) {
  const ref = useRef<HTMLDivElement>(null)
  const opts = useRef<MountOptions>({})
  opts.current = { mountMedia, onOpenLink, onResizeRow, onResizeImage, onResizeEmbed }
  const resizable = !!onResizeRow
  const imagesResizable = !!onResizeImage
  const embedsResizable = !!onResizeEmbed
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
      embedResizeLabels,
      imageResizeLabels,
      onOpenLink: (t, k, from) => opts.current.onOpenLink?.(t, k, from),
      onResizeRow: resizable ? (line, ratios) => opts.current.onResizeRow?.(line, ratios) : undefined,
      onResizeImage: imagesResizable ? (line, src, nth, width) => opts.current.onResizeImage?.(line, src, nth, width) : undefined,
      onResizeEmbed: embedsResizable ? (line, target, nth, h) => opts.current.onResizeEmbed?.(line, target, nth, h) : undefined,
    })
    m.update(latest.current)
    mount.current = m
    return () => {
      mount.current = null
      m.destroy()
    }
  }, [mountMedia, mountEmbed, embedResizeLabels, imageResizeLabels, resizable, imagesResizable, embedsResizable])
  // 打字時只更新有變的區塊（整片重畫會讓預覽一直閃、圖片重新載入）
  useEffect(() => mount.current?.update(html), [html])
  useEffect(() => {
    if (ref.current && codeActions?.length) return attachCodeActions(ref.current, codeActions)
  }, [codeActions])
  const linesKey = commentLines?.join(',') ?? ''
  useEffect(() => {
    if (ref.current) markCommentedBlocks(ref.current, linesKey ? linesKey.split(',').map(Number) : [])
  }, [html, linesKey])
  return (
    <div
      ref={ref}
      className={`sd-preview sd-reading ${className ?? ''}`}
      data-region={embedded ? undefined : 'preview'}
      data-testid={embedded ? 'embed-preview' : 'markdown-preview'}
    />
  )
}

/** 有留言的行所在的頂層區塊（data-line 小於等於那一行的最後一個）標上 `sd-commented`。 */
export function markCommentedBlocks(root: HTMLElement, lines: number[]) {
  const blocks = [...root.children].filter((c): c is HTMLElement => c instanceof HTMLElement && c.dataset.line !== undefined)
  const marked = new Set<HTMLElement>()
  for (const line of lines) {
    let hit: HTMLElement | undefined
    for (const b of blocks) {
      if (Number(b.dataset.line) <= line) hit = b
      else break
    }
    if (hit) marked.add(hit)
  }
  for (const b of blocks) b.classList.toggle('sd-commented', marked.has(b))
}
