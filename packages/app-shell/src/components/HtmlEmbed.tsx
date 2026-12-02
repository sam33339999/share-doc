// 嵌入的 HTML 頁面（筆記裡的 `![[HTML 頁面]]`）：用同一個沙盒顯示那一頁，那一頁改了這裡跟著更新。
// 外框（標題列、高度）由 editor 套件畫（embed.ts），這裡只負責內容，掛在編輯器 widget 或預覽的另一個 React root 裡。
import type { MountEmbed } from '@share-doc/editor'
import { initI18n, useT } from '@share-doc/i18n'
import { findByTitle, type TreeNode } from '@share-doc/model'
import { useSyncExternalStore, type ReactNode } from 'react'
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

const Notice = ({ children }: { children: ReactNode }) => (
  <span className="sd-embed-notice" data-testid="embed-notice">{children}</span>
)

function LiveHtml({ id, text }: { id: string; text: Y.Text }) {
  const t = useT()
  const html = useDebounced(useText(text), RENDER_DELAY_MS)
  if (!html.trim()) return <Notice>{t('embed.empty')}</Notice>
  return <HtmlSandbox html={html} network={pageNetwork(id)} />
}

function EmbeddedPage({ id }: { id: string }) {
  const t = useT()
  const doc = useYDoc(id)
  if (!doc) return <Notice>{t('app.loading')}</Notice>
  return <LiveHtml id={id} text={doc.getText('body')} />
}

function HtmlEmbed({ target, tree }: { target: string; tree: TreeStore }) {
  const t = useT()
  const nodes = useSyncExternalStore(tree.subscribe, tree.get)
  const node = findByTitle(nodes, target)
  if (!node) return <Notice>{t('embed.missing', { title: target })}</Notice>
  if (node.kind !== 'html') return <Notice>{t('embed.notHtml', { title: target })}</Notice>
  return <EmbeddedPage key={node.id} id={node.id} />
}

/** 給編輯器和預覽的 mountEmbed：在放內容的盒子裡掛一個 React root。 */
export function createEmbedMounter(host: HostContextValue, tree: TreeStore): MountEmbed {
  return (el, target) => {
    initI18n()
    const root = createRoot(el)
    root.render(
      <HostValueProvider value={host}>
        <HtmlEmbed target={target} tree={tree} />
      </HostValueProvider>,
    )
    // 在 CodeMirror 更新 DOM 的過程中同步 unmount 會有警告，延後一個 tick。
    return () => setTimeout(() => root.unmount(), 0)
  }
}
