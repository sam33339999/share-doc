// 嵌入的頁面（筆記裡的 `![[頁面]]`）：
// - HTML 頁面：用同一個沙盒顯示，沒有指定高度時框的高度跟著內容（沙盒回報，有上下限）
// - 筆記：唯讀的預覽（裡面的連結點得開、圖片和 GIF 照樣顯示，裡面的嵌入也照樣嵌入）
// 那一頁改了這裡跟著更新。外框（標題列、高度、調整高度的把手）由 editor 套件畫（embed.ts），
// 這裡只負責內容，掛在編輯器 widget 或預覽的另一個 React root 裡。
//
// 無限循環：A 嵌入 A、A 嵌入 B 又嵌入 A……每個框往外找它被包在哪些頁面裡（外層的 data-doc-id），
// 目標已經在外層就不再嵌入；另外最多嵌入 MAX_EMBED_DEPTH 層，免得一篇嵌入好幾篇、每篇又嵌入好幾篇。
import { autoEmbedHeight, MarkdownPreview, type Embed, type MountEmbed } from '@share-doc/editor'
import { initI18n, useT } from '@share-doc/i18n'
import { findByTitle, type TreeNode } from '@share-doc/model'
import { createContext, useContext, useEffect, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import type * as Y from 'yjs'
import { HostValueProvider, useYDoc, type HostContextValue } from '../host-context'
import { useText } from './EditorModes'
import { HtmlSandbox, pageNetwork, RENDER_DELAY_MS, useDebounced } from './HtmlPage'

/** 檔案樹（另一個 React root 拿不到 WorkspaceProvider，改用訂閱）。 */
export interface TreeStore {
  get: () => Map<string, TreeNode>
  subscribe: (cb: () => void) => () => void
}

export function createTreeStore(initial: Map<string, TreeNode>) {
  let tree = initial
  const listeners = new Set<() => void>()
  return {
    get: () => tree,
    subscribe: (cb: () => void) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    set: (next: Map<string, TreeNode>) => {
      if (next === tree) return
      tree = next
      listeners.forEach((l) => l())
    },
  }
}

/** 嵌入的筆記用的預覽選項（跟外層的預覽一樣能點連結、播 GIF）。 */
export interface EmbedPreviewOptions {
  mountMedia: (el: HTMLElement, url: string, alt: string, size: import('@share-doc/editor').ImageSize | null) => () => void
  onOpenLink: (target: string, kind: 'url' | 'wikilink', from?: HTMLElement) => void
}

/** 最多嵌入幾層（外層有幾個頁面）：再深就顯示說明。 */
export const MAX_EMBED_DEPTH = 3

/**
 * 自動高度時設定放內容的盒子的高度；null 是清掉（內容是說明文字或筆記時，盒子跟著內容的高度）。
 * 固定高度時是 undefined，什麼都不做。
 */
type FitHeight = ((height: number | null) => void) | undefined
const FitContext = createContext<FitHeight>(undefined)

/** 顯示說明時把自動高度清掉：頁面被清空、刪掉之後，框縮回只有說明的高度。 */
function Notice({ children }: { children: ReactNode }) {
  const fit = useContext(FitContext)
  useEffect(() => fit?.(null), [fit])
  return <span className="sd-embed-notice" data-testid="embed-notice">{children}</span>
}

function LiveHtml({ id, text }: { id: string; text: Y.Text }) {
  const t = useT()
  const fit = useContext(FitContext)
  const html = useDebounced(useText(text), RENDER_DELAY_MS)
  if (!html.trim()) return <Notice>{t('embed.empty')}</Notice>
  return <HtmlSandbox html={html} network={pageNetwork(id)} onContentHeight={fit} />
}

function NoteBody({ node, text, preview, mountEmbed }: { node: TreeNode; text: Y.Text; preview: EmbedPreviewOptions; mountEmbed: MountEmbed }) {
  const t = useT()
  const fit = useContext(FitContext)
  const value = useText(text)
  useEffect(() => fit?.(null), [fit])
  if (!value.trim()) return <Notice>{t('embed.empty')}</Notice>
  // data-doc-id：裡面的嵌入往外找得到這一頁（防循環），[[#t=2]] 這種同一篇的連結也找得到是哪一篇
  return (
    <div className="sd-embed-note" data-doc-id={node.id} data-link-path={node.title.trim()} data-testid="embed-note">
      <MarkdownPreview embedded text={value} mountMedia={preview.mountMedia} mountEmbed={mountEmbed} onOpenLink={preview.onOpenLink} />
    </div>
  )
}

function EmbeddedPage({ node, preview, mountEmbed }: { node: TreeNode; preview: EmbedPreviewOptions; mountEmbed: MountEmbed }) {
  const t = useT()
  const doc = useYDoc(node.id)
  if (!doc) return <Notice>{t('app.loading')}</Notice>
  const text = doc.getText('body')
  return node.kind === 'html' ? <LiveHtml id={node.id} text={text} /> : <NoteBody node={node} text={text} preview={preview} mountEmbed={mountEmbed} />
}

/** 這個框被包在哪些頁面裡（外層的 data-doc-id，由內往外）。 */
export function embedAncestors(el: HTMLElement): string[] {
  const out: string[] = []
  for (let e = el.parentElement?.closest<HTMLElement>('[data-doc-id]'); e; e = e.parentElement?.closest<HTMLElement>('[data-doc-id]')) {
    if (e.dataset.docId) out.push(e.dataset.docId)
  }
  return out
}

/** 掛上去之後才讀得到外層（編輯器的 widget、預覽的區塊在掛 React root 時可能還沒放進畫面）。 */
function useAncestors(el: HTMLElement): string[] | null {
  const [ancestors, setAncestors] = useState<string[] | null>(null)
  useLayoutEffect(() => {
    let frame = 0
    const read = () => {
      if (el.isConnected) setAncestors(embedAncestors(el))
      else frame = requestAnimationFrame(read)
    }
    read()
    return () => cancelAnimationFrame(frame)
  }, [el])
  return ancestors
}

function PageEmbed({ target, tree, el, preview, mountEmbed }: {
  target: string
  tree: TreeStore
  el: HTMLElement
  preview: EmbedPreviewOptions
  mountEmbed: MountEmbed
}) {
  const t = useT()
  const nodes = useSyncExternalStore(tree.subscribe, tree.get)
  const ancestors = useAncestors(el)
  const node = findByTitle(nodes, target)
  const kind = node?.kind
  // 標題列的圖示跟著種類（CSS 用 data-kind）
  useEffect(() => {
    const frame = el.closest<HTMLElement>('.sd-embed')
    if (!frame) return
    if (kind) frame.dataset.kind = kind
    else delete frame.dataset.kind
  }, [el, kind])
  if (!node) return <Notice>{t('embed.missing', { title: target })}</Notice>
  if (node.kind !== 'html' && node.kind !== 'note') return <Notice>{t('embed.notEmbeddable', { title: target })}</Notice>
  if (ancestors === null) return null
  if (ancestors.includes(node.id)) return <Notice>{t('embed.loop', { title: target })}</Notice>
  if (ancestors.length > MAX_EMBED_DEPTH) return <Notice>{t('embed.tooDeep', { count: MAX_EMBED_DEPTH })}</Notice>
  return <EmbeddedPage key={node.id} node={node} preview={preview} mountEmbed={mountEmbed} />
}

/**
 * 給編輯器和預覽的 mountEmbed：在放內容的盒子裡掛一個 React root。
 * 嵌入的筆記裡如果又有嵌入，用的也是這個 mountEmbed。
 */
export function createEmbedMounter(host: HostContextValue, tree: TreeStore, preview: EmbedPreviewOptions): MountEmbed {
  const mount: MountEmbed = (el, { target, height }: Embed) => {
    initI18n()
    const fit: FitHeight =
      height === null
        ? (h) => {
            if (h === null) el.style.height = ''
            else if (!el.closest('.sd-resizing')) el.style.height = `${autoEmbedHeight(h)}px`
          }
        : undefined
    const root = createRoot(el)
    root.render(
      <HostValueProvider value={host}>
        <FitContext.Provider value={fit}>
          <PageEmbed target={target} tree={tree} el={el} preview={preview} mountEmbed={mount} />
        </FitContext.Provider>
      </HostValueProvider>,
    )
    // 在 CodeMirror 更新 DOM 的過程中同步 unmount 會有警告，延後一個 tick。
    return () => setTimeout(() => root.unmount(), 0)
  }
  return mount
}
