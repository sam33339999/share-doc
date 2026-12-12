// HTML 頁面：正文（`body`）是 HTML 原始碼，預覽放在沙盒（iframe）裡執行。
// 沙盒怎麼做、為什麼這樣做，見 packages/editor/src/html-sandbox.ts。
import {
  htmlLanguage, isBundlePage, MarkdownEditor, renderBundlePage, SANDBOX_FLAGS, SANDBOX_HEIGHT, SANDBOX_NAVIGATE, SANDBOX_READY, SANDBOX_RENDER, sandboxUrl,
  type BundleAsset, type SandboxNetwork,
} from '@share-doc/editor'
import { useT } from '@share-doc/i18n'
import type { TreeNode } from '@share-doc/model'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { Code, CornerUpLeft, Eye, Globe, PanelsLeftRight } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Awareness } from 'y-protocols/awareness'
import type * as Y from 'yjs'
import { useYDoc } from '../host-context'
import { PresenceAvatars, useAwareness } from '../presence'
import { useSite, useSiteBundle } from '../site'
import { useText } from './EditorModes'
import { useIsMobile } from '../mobile'
import { AiButton } from './AiChat'
import { Breadcrumbs, TitleInput, TrashBanner } from './NotePage'
import { ShareButton } from './ShareDialog'
import { SiteButton } from './SiteFiles'
import { useReadOnly } from './SyncPanel'
import { HistoryButton } from './VersionHistory'

export const HTML_MODES = ['source', 'split', 'preview'] as const
export type HtmlMode = (typeof HTML_MODES)[number]

const modeKey = (id: string) => `sd:html-mode:${id}`
const netKey = (id: string) => `sd:html-net:${id}`

/** 這台裝置是否允許這個 HTML 頁面連網（嵌入到筆記裡時也照這個設定）。 */
export const pageNetwork = (id: string): SandboxNetwork => (localStorage.getItem(netKey(id)) === '1' ? 'network' : 'offline')

/** 每個 HTML 頁面記住自己的顯示方式；沒記過時，空的頁面用分割、有內容的用預覽。 */
function useHtmlMode(docId: string, text: Y.Text | null) {
  const [mode, setModeState] = useState<HtmlMode | null>(() => (localStorage.getItem(modeKey(docId)) as HtmlMode | null) ?? null)
  const setMode = (m: HtmlMode) => {
    localStorage.setItem(modeKey(docId), m)
    setModeState(m)
  }
  const fallback: HtmlMode = text && text.length > 0 ? 'preview' : 'split'
  return [mode && HTML_MODES.includes(mode) ? mode : fallback, setMode] as const
}

/** 這台裝置是否允許這個頁面連網（不同步：別人不能替你打開）。 */
function useNetwork(docId: string) {
  const [on, setOn] = useState(() => localStorage.getItem(netKey(docId)) === '1')
  const set = (v: boolean) => {
    if (v) localStorage.setItem(netKey(docId), '1')
    else localStorage.removeItem(netKey(docId))
    setOn(v)
  }
  return [on, set] as const
}

/** 內容改了之後多久才重新載入沙盒（打字、MCP 一段一段寫入時不要每個字都重跑）。 */
export const RENDER_DELAY_MS = 300

export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    if (Object.is(v, value)) return
    const timer = setTimeout(() => setV(value), ms)
    return () => clearTimeout(timer)
  }, [value, ms, v])
  return v
}

/** FNV-1a：只用來判斷內容有沒有變。 */
function hash(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193)
  return (h >>> 0).toString(36)
}

/** 檔案換了（重新上傳）就算內容一樣也要重建 iframe。 */
let assetsSeq = 0

/**
 * 在沙盒裡顯示一段 HTML。內容或連網設定改變時重建 iframe（document.write 之後外殼就不再收訊息了）。
 * 外殼載入後會送 ready，這邊才把 HTML 傳過去，所以不會在外殼還沒準備好時送出。
 * 有 `onContentHeight` 時請外殼持續回報內容的高度（頁面自己回報的數字，呼叫端要限制範圍）。
 * `assets`：頁面附帶的檔案（見 html-bundle.ts），外殼在沙盒裡替它們建網址；`onNavigate`：頁面要換到這包裡的另一頁
 * （path 是頁面自己送來的，呼叫端要檢查）。
 */
export function HtmlSandbox({ html, assets, network = 'offline', className, onContentHeight, onNavigate }: {
  html: string
  assets?: BundleAsset[]
  network?: SandboxNetwork
  className?: string
  onContentHeight?: (height: number) => void
  onNavigate?: (path: string, hash: string) => void
}) {
  const t = useT()
  const frame = useRef<HTMLIFrameElement>(null)
  const latest = useRef({ html, assets })
  latest.current = { html, assets }
  const onNav = useRef(onNavigate)
  onNav.current = onNavigate
  const onHeight = useRef(onContentHeight)
  onHeight.current = onContentHeight
  const src = useMemo(() => sandboxUrl(network, location.href), [network])
  // 內容改變就換一個新的 iframe（key 不同）
  const assetsId = useMemo(() => ++assetsSeq, [assets])
  const key = useMemo(() => `${network}:${assetsId}:${html.length}:${hash(html)}`, [html, network, assetsId])
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const win = frame.current?.contentWindow
      if (!win || e.source !== win) return
      const data = e.data as { type?: string; height?: unknown; path?: unknown; hash?: unknown } | null
      if (data?.type === SANDBOX_NAVIGATE) {
        if (typeof data.path === 'string') onNav.current?.(data.path, typeof data.hash === 'string' ? data.hash : '')
        return
      }
      if (data?.type === SANDBOX_HEIGHT) {
        if (typeof data.height === 'number' && Number.isFinite(data.height)) onHeight.current?.(data.height)
        return
      }
      if (data?.type !== SANDBOX_READY) return
      // 外殼是不透明來源（opaque origin），只能用 '*'；收訊的對象已經用 e.source 確認過了
      win.postMessage({ type: SANDBOX_RENDER, ...latest.current, measure: !!onHeight.current }, '*')
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])
  return (
    <iframe
      key={key}
      ref={frame}
      src={src}
      sandbox={SANDBOX_FLAGS}
      referrerPolicy="no-referrer"
      title={t('html.frameTitle')}
      className={cn('block h-full w-full border-0 bg-white', className)}
      data-testid="html-sandbox"
      data-network={network}
    />
  )
}

function HtmlModeSwitch({ mode, onChange }: { mode: HtmlMode; onChange: (m: HtmlMode) => void }) {
  const t = useT()
  const icons: Record<HtmlMode, typeof Code> = { source: Code, split: PanelsLeftRight, preview: Eye }
  // 手機版面放不下左右兩欄：沒有分割模式；按鈕只留圖示
  const mobile = useIsMobile()
  return (
    <div className="flex shrink-0 items-center rounded-md border p-0.5" role="radiogroup" aria-label={t('html.modeLabel')} data-region="html-mode-switch">
      {HTML_MODES.filter((m) => !mobile || m !== 'split').map((m) => {
        const Icon = icons[m]
        return (
          <button
            key={m}
            role="radio"
            aria-checked={mode === m}
            className={cn('flex items-center gap-1 rounded px-2 py-0.5 text-xs max-md:px-2.5 max-md:py-1.5', mode === m ? 'bg-muted font-medium' : 'text-muted-foreground hover:text-foreground')}
            onClick={() => onChange(m)}
            aria-label={t(`html.${m}`)}
            data-testid={`html-mode-${m}`}
          >
            <Icon className="size-3.5 max-md:size-4" />
            <span className="max-md:hidden">{t(`html.${m}`)}</span>
          </button>
        )
      })}
    </div>
  )
}

function NetworkToggle({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  const t = useT()
  return (
    <button
      role="switch"
      aria-checked={on}
      title={t('html.networkHint')}
      className={cn('flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs', on ? 'border-primary/50 bg-primary/10 text-primary' : 'text-muted-foreground hover:text-foreground')}
      onClick={() => onChange(!on)}
      data-testid="html-network"
    >
      <Globe className="size-3.5" />
      {t('html.network')}
    </button>
  )
}

const READ_ONLY = [EditorState.readOnly.of(true), EditorView.editable.of(false)]

function HtmlSourceEditor({ docId, text, awareness }: { docId: string; text: Y.Text; awareness: Awareness | null }) {
  const t = useT()
  const readOnly = useReadOnly(docId)
  const language = useMemo(() => htmlLanguage(), [])
  return (
    <MarkdownEditor
      key={readOnly ? 'ro' : 'rw'}
      text={text}
      awareness={awareness}
      language={language}
      extensions={readOnly ? READ_ONLY : []}
      placeholder={t('html.placeholder')}
      className="h-full"
    />
  )
}

/**
 * 顯示一個 HTML 頁面：`html` 是入口的原始碼（正文，或版本歷史裡的某一版）。
 * 有附帶檔案（上傳的 zip）時把檔案一起送進沙盒；點了連到這包裡另一頁的連結就換成顯示那一頁，上面多一條可以回入口的列。
 */
export function HtmlView({ doc, html, network = 'offline', className, onContentHeight }: {
  doc: Y.Doc
  html: string
  network?: SandboxNetwork
  className?: string
  onContentHeight?: (height: number) => void
}) {
  const t = useT()
  const site = useSite(doc)
  const loaded = useSiteBundle(site)
  const [at, setAt] = useState<{ path: string; hash: string } | null>(null)
  const ready = loaded?.status === 'ready' ? loaded : null
  // 重新上傳後那一頁可能不在了：回到入口
  const page = site && ready && at && at.path !== site.entry && isBundlePage(ready.bundle, at.path) ? at.path : site?.entry
  const render = useMemo(() => {
    if (!site || !ready || !page) return null
    const source = page === site.entry ? html : new TextDecoder().decode(ready.files.get(page)!.data)
    return renderBundlePage(ready.bundle, page, source, at?.path === page ? at.hash : '')
  }, [site, ready, page, html, at])
  if (!site) return <HtmlSandbox html={html} network={network} className={className} onContentHeight={onContentHeight} />
  if (!render || !ready) return <div className="p-8 text-sm text-muted-foreground" data-testid="site-loading">{t('site.loading')}</div>
  return (
    <div className="flex h-full flex-col" data-testid="site-view" data-site-page={page}>
      {(page !== site.entry || ready.missing.length > 0) && (
        <div className="flex shrink-0 items-center gap-2 border-b bg-muted px-3 py-1 text-xs text-muted-foreground">
          {page !== site.entry && (
            <>
              <button className="flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-background hover:text-foreground" onClick={() => setAt(null)} data-testid="site-back">
                <CornerUpLeft className="size-3.5" />
                {t('site.backToEntry')}
              </button>
              <span className="truncate font-mono" data-testid="site-page">{page}</span>
            </>
          )}
          {ready.missing.length > 0 && <span className="ml-auto" data-testid="site-missing" title={ready.missing.join('\n')}>{t('site.missing', { count: ready.missing.length })}</span>}
        </div>
      )}
      <div className="min-h-0 flex-1">
        <HtmlSandbox
          html={render.html}
          assets={render.assets}
          network={network}
          className={className}
          onContentHeight={onContentHeight}
          onNavigate={(path, hash) => isBundlePage(ready.bundle, path) && setAt({ path, hash })}
        />
      </div>
    </div>
  )
}

function Preview({ doc, text, network }: { doc: Y.Doc; text: Y.Text; network: boolean }) {
  const t = useT()
  const html = useDebounced(useText(text), RENDER_DELAY_MS)
  if (!html.trim()) return <div className="p-8 text-sm text-muted-foreground" data-testid="html-empty">{t('html.empty')}</div>
  return <HtmlView doc={doc} html={html} network={network ? 'network' : 'offline'} />
}

export function HtmlPage({ node }: { node: TreeNode }) {
  const doc = useYDoc(node.id)
  const t = useT()
  const awareness = useAwareness(node.id, doc)
  const text = doc?.getText('body') ?? null
  const [saved, setMode] = useHtmlMode(node.id, text)
  // 手機版面沒有分割模式：有內容就看預覽，空的就寫原始碼（記住的選擇不動）
  const mobile = useIsMobile()
  const mode: HtmlMode = mobile && saved === 'split' ? (text && text.length > 0 ? 'preview' : 'source') : saved
  const [network, setNetwork] = useNetwork(node.id)
  const editorBox = useRef<HTMLDivElement>(null)
  const focusEditor = () => {
    const content = editorBox.current?.querySelector<HTMLElement>('.cm-content')
    const view = content && EditorView.findFromDOM(content)
    view?.focus()
  }
  return (
    <div className="flex h-full flex-col" data-region="html-page" data-testid="html-page" data-doc-id={node.id} data-link-path={node.title.trim()}>
      <TrashBanner node={node} />
      <Breadcrumbs node={node} />
      {/* 手機版面：標題一列，按鈕另一列（放不下就左右捲） */}
      <div className="flex items-center gap-3 px-6 pt-3 pb-2 max-md:flex-wrap max-md:gap-x-1 max-md:gap-y-1 max-md:overflow-x-auto max-md:px-3 max-md:[&>*]:shrink-0 max-md:[&>*]:whitespace-nowrap">
        <div className="min-w-0 flex-1 max-md:basis-full">
          <TitleInput node={node} onEnter={mode === 'preview' ? undefined : focusEditor} />
        </div>
        {mode !== 'source' && <NetworkToggle on={network} onChange={setNetwork} />}
        {doc && text && <SiteButton docId={node.id} doc={doc} text={text} title={node.title} />}
        <HistoryButton docId={node.id} text={text} renderContent={(html) => <div className="h-[60vh]">{doc && <HtmlView doc={doc} html={html} />}</div>} />
        <AiButton />
        <ShareButton node={node} />
        <PresenceAvatars awareness={awareness} />
        <HtmlModeSwitch mode={mode} onChange={setMode} />
      </div>
      {doc && text ? (
        <div className="flex min-h-0 flex-1 border-t" data-html-mode={mode}>
          {mode !== 'preview' && (
            <div ref={editorBox} className={cn('min-w-0 overflow-hidden', mode === 'split' ? 'w-1/2 border-r' : 'flex-1')} data-testid="html-source">
              <HtmlSourceEditor docId={node.id} text={text} awareness={awareness} />
            </div>
          )}
          {mode !== 'source' && (
            <div className="min-w-0 flex-1" data-testid="html-preview">
              <Preview doc={doc} text={text} network={network} />
            </div>
          )}
        </div>
      ) : (
        <div className="p-8 text-muted-foreground">{t('app.loading')}</div>
      )}
    </div>
  )
}
