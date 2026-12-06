// 嵌入的頁面（筆記裡的 `![[頁面]]`）：
// - HTML 頁面：用同一個沙盒顯示，沒有指定高度時框的高度跟著內容（沙盒回報，有上下限）
// - 筆記、資料列（`![[資料庫/列]]`）：正文的唯讀預覽（裡面的連結點得開、圖片和 GIF 照樣顯示，裡面的嵌入也照樣嵌入）
// - 資料庫：唯讀的資料庫檢視（可以切換檢視；點一列到資料庫頁面打開那一列，要編輯就點標題列進去）
// 那一頁改了這裡跟著更新。外框（標題列、高度、調整高度的把手）由 editor 套件畫（embed.ts），
// 這裡只負責內容，掛在編輯器 widget 或預覽的另一個 React root 裡。
//
// 無限循環：A 嵌入 A、A 嵌入 B 又嵌入 A……每個框往外找它被包在哪些頁面裡（外層的 data-doc-id），
// 目標已經在外層就不再嵌入；另外最多嵌入 MAX_EMBED_DEPTH 層，免得一篇嵌入好幾篇、每篇又嵌入好幾篇。
import { DatabaseView } from '@share-doc/database-view'
import { autoEmbedHeight, MarkdownPreview, type Embed, type MountEmbed } from '@share-doc/editor'
import { initI18n, useT } from '@share-doc/i18n'
import { findByTitle, findRowByTitle, isInTrash, rowLinkCandidates, rowLinkPath, type TreeNode } from '@share-doc/model'
import { TooltipProvider } from '@share-doc/ui-kit/components/tooltip'
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import type * as Y from 'yjs'
import { HostValueProvider, useHost, useYDoc, type HostContextValue } from '../host-context'
import { useDbRows } from '../links'
import { useText } from './EditorModes'
import { HtmlView, pageNetwork, RENDER_DELAY_MS, useDebounced } from './HtmlPage'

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

/** 嵌入的內容要用到的東西（另一個 React root 拿不到 app 的 context）。 */
export interface EmbedPreviewOptions {
  /** 嵌入的筆記：跟外層的預覽一樣能點連結、播 GIF。 */
  mountMedia: (el: HTMLElement, url: string, alt: string, size: import('@share-doc/editor').ImageSize | null) => () => void
  onOpenLink: (target: string, kind: 'url' | 'wikilink', from?: HTMLElement) => void
  /** 嵌入的資料庫：Workspace Doc（人員清單）、點一列時打開那一列。 */
  workspace: () => Y.Doc
  openRow: (dbId: string, rowId: string) => void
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

function LiveHtml({ id, doc, text }: { id: string; doc: Y.Doc; text: Y.Text }) {
  const t = useT()
  const fit = useContext(FitContext)
  const html = useDebounced(useText(text), RENDER_DELAY_MS)
  if (!html.trim()) return <Notice>{t('embed.empty')}</Notice>
  return <HtmlView doc={doc} html={html} network={pageNetwork(id)} onContentHeight={fit} />
}

/** 筆記、資料列的正文。`linkPath` 是 `[[#t=2]]`、複製 GIF 連結用的路徑（筆記標題或「資料庫/列」）。 */
function NoteBody({ id, linkPath, text, preview, mountEmbed }: { id: string; linkPath: string; text: Y.Text; preview: EmbedPreviewOptions; mountEmbed: MountEmbed }) {
  const t = useT()
  const fit = useContext(FitContext)
  const value = useText(text)
  useEffect(() => fit?.(null), [fit])
  if (!value.trim()) return <Notice>{t('embed.empty')}</Notice>
  // data-doc-id：裡面的嵌入往外找得到這一頁（防循環），[[#t=2]] 這種同一篇的連結也找得到是哪一篇
  return (
    <div className="sd-embed-note" data-doc-id={id} data-link-path={linkPath} data-testid="embed-note">
      <MarkdownPreview embedded text={value} mountMedia={preview.mountMedia} mountEmbed={mountEmbed} onOpenLink={preview.onOpenLink} />
    </div>
  )
}

/** 筆記、資料列、HTML 頁面：讀那一份文件的正文。 */
function EmbeddedDoc({ id, kind, linkPath, preview, mountEmbed }: {
  id: string
  kind: 'html' | 'note'
  linkPath: string
  preview: EmbedPreviewOptions
  mountEmbed: MountEmbed
}) {
  const t = useT()
  const doc = useYDoc(id)
  if (!doc) return <Notice>{t('app.loading')}</Notice>
  const text = doc.getText('body')
  return kind === 'html' ? <LiveHtml id={id} doc={doc} text={text} /> : <NoteBody id={id} linkPath={linkPath} text={text} preview={preview} mountEmbed={mountEmbed} />
}

/** 唯讀的資料庫檢視：點一列到資料庫頁面打開那一列。 */
function EmbeddedDatabase({ node, nodes, preview }: { node: TreeNode; nodes: Map<string, TreeNode>; preview: EmbedPreviewOptions }) {
  const { host, registry } = useHost()
  const fit = useContext(FitContext)
  useEffect(() => fit?.(null), [fit])
  const databases = useMemo(
    () => [...nodes.values()].filter((n) => n.kind === 'database' && !isInTrash(nodes, n.id)).map((n) => ({ id: n.id, title: n.title || '—' })),
    [nodes],
  )
  return (
    <div className="sd-embed-database" data-doc-id={node.id} data-testid="embed-database">
      <DatabaseView
        host={host}
        registry={registry}
        dbId={node.id}
        databases={databases}
        workspace={preview.workspace()}
        readOnly
        renderRowBody={() => null}
        openRow={null}
        onOpenRowChange={(rowId) => rowId && preview.openRow(node.id, rowId)}
      />
    </div>
  )
}

/** 要嵌入的東西：找到的頁面或資料列。 */
type Resolved =
  | { kind: 'node'; node: TreeNode }
  | { kind: 'row'; dbId: string; rowId: string; linkPath: string }
  | { kind: 'missing' }
  | { kind: 'loading' }

/**
 * `![[資料庫/列]]`：跟連結一樣，`/` 左邊是資料庫（資料庫標題本身有 `/` 時每個 `/` 都試，用最短的那個）。
 * 列改名、新增時跟著更新。
 */
function useRowTarget(nodes: Map<string, TreeNode>, target: string, enabled: boolean): Resolved {
  const candidate = enabled ? rowLinkCandidates(nodes, target)[0] : undefined
  const rows = useDbRows(candidate?.db.id ?? '')
  if (!candidate) return { kind: 'missing' }
  if (!rows) return { kind: 'loading' }
  const row = findRowByTitle(rows, candidate.rowTitle)
  return row ? { kind: 'row', dbId: candidate.db.id, rowId: row.id, linkPath: rowLinkPath(candidate.db.title, row.title) } : { kind: 'missing' }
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
  const row = useRowTarget(nodes, target, !node)
  const resolved: Resolved = node ? { kind: 'node', node } : row
  const kind = resolved.kind === 'node' ? resolved.node.kind : resolved.kind === 'row' ? 'row' : undefined
  // 標題列的圖示跟著種類（CSS 用 data-kind）
  useEffect(() => {
    const frame = el.closest<HTMLElement>('.sd-embed')
    if (!frame) return
    if (kind) frame.dataset.kind = kind
    else delete frame.dataset.kind
  }, [el, kind])
  if (resolved.kind === 'loading') return <Notice>{t('app.loading')}</Notice>
  if (resolved.kind === 'missing') return <Notice>{t('embed.missing', { title: target })}</Notice>
  if (resolved.kind === 'node' && resolved.node.kind !== 'html' && resolved.node.kind !== 'note' && resolved.node.kind !== 'database') {
    return <Notice>{t('embed.notEmbeddable', { title: target })}</Notice>
  }
  if (ancestors === null) return null
  const id = resolved.kind === 'node' ? resolved.node.id : resolved.rowId
  if (ancestors.includes(id)) return <Notice>{t('embed.loop', { title: target })}</Notice>
  if (ancestors.length > MAX_EMBED_DEPTH) return <Notice>{t('embed.tooDeep', { count: MAX_EMBED_DEPTH })}</Notice>
  if (resolved.kind === 'row') return <EmbeddedDoc key={id} id={id} kind="note" linkPath={resolved.linkPath} preview={preview} mountEmbed={mountEmbed} />
  const n = resolved.node
  if (n.kind === 'database') return <EmbeddedDatabase key={id} node={n} nodes={nodes} preview={preview} />
  return <EmbeddedDoc key={id} id={id} kind={n.kind === 'html' ? 'html' : 'note'} linkPath={n.title.trim()} preview={preview} mountEmbed={mountEmbed} />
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
        <TooltipProvider delayDuration={400}>
          <FitContext.Provider value={fit}>
            <PageEmbed target={target} tree={tree} el={el} preview={preview} mountEmbed={mount} />
          </FitContext.Provider>
        </TooltipProvider>
      </HostValueProvider>,
    )
    // 在 CodeMirror 更新 DOM 的過程中同步 unmount 會有警告，延後一個 tick。
    return () => setTimeout(() => root.unmount(), 0)
  }
  return mount
}
