// HTML 頁面：正文（`body`）是 HTML 原始碼，預覽放在沙盒（iframe）裡執行。
// 沙盒怎麼做、為什麼這樣做，見 packages/editor/src/html-sandbox.ts。
import { htmlLanguage, MarkdownEditor, SANDBOX_FLAGS, SANDBOX_HEIGHT, SANDBOX_READY, SANDBOX_RENDER, sandboxUrl, type SandboxNetwork } from '@share-doc/editor'
import { useT } from '@share-doc/i18n'
import type { TreeNode } from '@share-doc/model'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { Code, Eye, Globe, PanelsLeftRight } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Awareness } from 'y-protocols/awareness'
import type * as Y from 'yjs'
import { useYDoc } from '../host-context'
import { PresenceAvatars, useAwareness } from '../presence'
import { useText } from './EditorModes'
import { AiButton } from './AiChat'
import { Breadcrumbs, TitleInput, TrashBanner } from './NotePage'
import { ShareButton } from './ShareDialog'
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

/**
 * 在沙盒裡顯示一段 HTML。內容或連網設定改變時重建 iframe（document.write 之後外殼就不再收訊息了）。
 * 外殼載入後會送 ready，這邊才把 HTML 傳過去，所以不會在外殼還沒準備好時送出。
 * 有 `onContentHeight` 時請外殼持續回報內容的高度（頁面自己回報的數字，呼叫端要限制範圍）。
 */
export function HtmlSandbox({ html, network = 'offline', className, onContentHeight }: {
  html: string
  network?: SandboxNetwork
  className?: string
  onContentHeight?: (height: number) => void
}) {
  const t = useT()
  const frame = useRef<HTMLIFrameElement>(null)
  const latest = useRef(html)
  latest.current = html
  const onHeight = useRef(onContentHeight)
  onHeight.current = onContentHeight
  const src = useMemo(() => sandboxUrl(network, location.href), [network])
  // 內容改變就換一個新的 iframe（key 不同）
  const key = useMemo(() => `${network}:${html.length}:${hash(html)}`, [html, network])
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const win = frame.current?.contentWindow
      if (!win || e.source !== win) return
      const data = e.data as { type?: string; height?: unknown } | null
      if (data?.type === SANDBOX_HEIGHT) {
        if (typeof data.height === 'number' && Number.isFinite(data.height)) onHeight.current?.(data.height)
        return
      }
      if (data?.type !== SANDBOX_READY) return
      // 外殼是不透明來源（opaque origin），只能用 '*'；收訊的對象已經用 e.source 確認過了
      win.postMessage({ type: SANDBOX_RENDER, html: latest.current, measure: !!onHeight.current }, '*')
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
  return (
    <div className="flex items-center rounded-md border p-0.5" role="radiogroup" aria-label={t('html.modeLabel')} data-region="html-mode-switch">
      {HTML_MODES.map((m) => {
        const Icon = icons[m]
        return (
          <button
            key={m}
            role="radio"
            aria-checked={mode === m}
            className={cn('flex items-center gap-1 rounded px-2 py-0.5 text-xs', mode === m ? 'bg-muted font-medium' : 'text-muted-foreground hover:text-foreground')}
            onClick={() => onChange(m)}
            data-testid={`html-mode-${m}`}
          >
            <Icon className="size-3.5" />
            {t(`html.${m}`)}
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

function Preview({ text, network }: { text: Y.Text; network: boolean }) {
  const t = useT()
  const html = useDebounced(useText(text), RENDER_DELAY_MS)
  if (!html.trim()) return <div className="p-8 text-sm text-muted-foreground" data-testid="html-empty">{t('html.empty')}</div>
  return <HtmlSandbox html={html} network={network ? 'network' : 'offline'} />
}

export function HtmlPage({ node }: { node: TreeNode }) {
  const doc = useYDoc(node.id)
  const t = useT()
  const awareness = useAwareness(node.id, doc)
  const text = doc?.getText('body') ?? null
  const [mode, setMode] = useHtmlMode(node.id, text)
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
      <div className="flex items-center gap-3 px-6 pt-3 pb-2">
        <div className="min-w-0 flex-1">
          <TitleInput node={node} onEnter={mode === 'preview' ? undefined : focusEditor} />
        </div>
        {mode !== 'source' && <NetworkToggle on={network} onChange={setNetwork} />}
        <HistoryButton docId={node.id} text={text} renderContent={(html) => <div className="h-[60vh]"><HtmlSandbox html={html} /></div>} />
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
              <Preview text={text} network={network} />
            </div>
          )}
        </div>
      ) : (
        <div className="p-8 text-muted-foreground">{t('app.loading')}</div>
      )}
    </div>
  )
}
