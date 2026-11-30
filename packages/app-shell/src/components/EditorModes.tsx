import { blockAt, joinWithNext, MarkdownEditor, MarkdownPreview, rowInfo, setAlign, setRatios, sourceMode, splitRow } from '@share-doc/editor'
import { useT } from '@share-doc/i18n'
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuLabel, ContextMenuSeparator, ContextMenuSub,
  ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger,
} from '@share-doc/ui-kit/components/context-menu'
import { cn } from '@share-doc/ui-kit/lib/utils'
import type { EditorView } from '@codemirror/view'
import { AlignCenter, AlignLeft, AlignRight, Code, Columns2, Eye, PenLine, Rows2, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type * as Y from 'yjs'
import { useEditorOptions } from './NotePage'

export type EditorMode = 'source' | 'hybrid' | 'preview'
const modeKey = (id: string) => `sd:mode:${id}`

/** 每篇筆記記住自己的顯示模式，預設是混合模式。 */
export function useEditorMode(docId: string) {
  const [mode, setModeState] = useState<EditorMode>(() => (localStorage.getItem(modeKey(docId)) as EditorMode) || 'hybrid')
  const lastEdit = useRef<EditorMode>(mode === 'preview' ? 'hybrid' : mode)
  const setMode = (m: EditorMode) => {
    if (m !== 'preview') lastEdit.current = m
    localStorage.setItem(modeKey(docId), m)
    setModeState(m)
  }
  // Ctrl+E：在編輯（上一次的編輯模式）和預覽之間切換
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'e') {
        e.preventDefault()
        setMode(mode === 'preview' ? lastEdit.current : 'preview')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })
  return [mode, setMode] as const
}

export function ModeSwitch({ mode, onChange }: { mode: EditorMode; onChange: (m: EditorMode) => void }) {
  const t = useT()
  const items: { m: EditorMode; icon: typeof Code }[] = [
    { m: 'source', icon: Code },
    { m: 'hybrid', icon: PenLine },
    { m: 'preview', icon: Eye },
  ]
  return (
    <div className="flex items-center rounded-md border p-0.5" role="radiogroup" aria-label={t('mode.label')} title={t('mode.toggleHint')} data-region="mode-switch">
      {items.map(({ m, icon: Icon }) => (
        <button
          key={m}
          role="radio"
          aria-checked={mode === m}
          className={cn('flex items-center gap-1 rounded px-2 py-0.5 text-xs', mode === m ? 'bg-muted font-medium' : 'text-muted-foreground hover:text-foreground')}
          onClick={() => onChange(m)}
          data-testid={`mode-${m}`}
        >
          <Icon className="size-3.5" />
          {t(`mode.${m}`)}
        </button>
      ))}
    </div>
  )
}

/** Y.Text 的目前內容（預覽模式用；內容改變時重新 render）。 */
function useText(text: Y.Text) {
  const [value, setValue] = useState(() => text.toString())
  useEffect(() => {
    const update = () => setValue(text.toString())
    update()
    text.observe(update)
    return () => text.unobserve(update)
  }, [text])
  return value
}

function LayoutMenu({ view, pos, children }: { view: EditorView | null; pos: number | null; children: React.ReactNode }) {
  const t = useT()
  const block = view && pos !== null ? blockAt(view.state, pos) : null
  const row = view && pos !== null ? rowInfo(view.state, pos) : null
  const run = (f: (v: EditorView, p: number) => unknown) => () => {
    if (view && pos !== null) {
      f(view, pos)
      view.focus()
    }
  }
  const presets = row ? (row.columns === 2 ? [[1, 1], [1, 2], [2, 1]] : row.columns === 3 ? [[1, 1, 1], [1, 2, 1], [2, 1, 1]] : [Array(row.columns).fill(1)]) : []
  const aligned = block && block.kind !== 'block' && block.kind !== 'row'
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent className="w-56" data-testid="layout-menu">
        <ContextMenuLabel>{t('layout.title')}</ContextMenuLabel>
        {!block ? (
          <ContextMenuItem disabled>{t('layout.noBlock')}</ContextMenuItem>
        ) : (
          <>
            <ContextMenuItem onSelect={run((v, p) => setAlign(v, p, 'left'))} data-testid="layout-left">
              <AlignLeft /> {t('layout.alignLeft')}
            </ContextMenuItem>
            <ContextMenuItem onSelect={run((v, p) => setAlign(v, p, 'center'))} data-testid="layout-center">
              <AlignCenter /> {t('layout.alignCenter')}
            </ContextMenuItem>
            <ContextMenuItem onSelect={run((v, p) => setAlign(v, p, 'right'))} data-testid="layout-right">
              <AlignRight /> {t('layout.alignRight')}
            </ContextMenuItem>
            {aligned && (
              <ContextMenuItem onSelect={run((v, p) => setAlign(v, p, null))} data-testid="layout-unalign">
                <X /> {t('layout.alignNone')}
              </ContextMenuItem>
            )}
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={run(joinWithNext)} data-testid="layout-join">
              <Columns2 /> {t('layout.joinNext')}
            </ContextMenuItem>
            {row && (
              <>
                <ContextMenuItem onSelect={run(splitRow)} data-testid="layout-split">
                  <Rows2 /> {t('layout.splitRow')}
                </ContextMenuItem>
                <ContextMenuSub>
                  <ContextMenuSubTrigger data-testid="layout-ratios">{t('layout.ratios')}</ContextMenuSubTrigger>
                  <ContextMenuSubContent>
                    {presets.map((r) => (
                      <ContextMenuItem key={r.join(':')} onSelect={run((v, p) => setRatios(v, p, r))} data-testid={`layout-ratio-${r.join('-')}`}>
                        {r.join(' : ')}
                      </ContextMenuItem>
                    ))}
                  </ContextMenuSubContent>
                </ContextMenuSub>
              </>
            )}
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
}

/** 依模式顯示原始碼編輯器、混合模式編輯器或預覽。 */
export function ModalEditor({ docId, text, mode, placeholder, editorRef }: {
  docId: string
  text: Y.Text
  mode: EditorMode
  placeholder: string
  editorRef?: React.Ref<HTMLDivElement>
}) {
  const live = useEditorOptions()
  const value = useText(text)
  const [view, setView] = useState<EditorView | null>(null)
  const [menuPos, setMenuPos] = useState<number | null>(null)
  if (mode === 'preview') {
    return <MarkdownPreview text={value} mountMedia={live.mountMedia} onOpenLink={live.onOpenLink} />
  }
  return (
    <LayoutMenu view={view} pos={menuPos}>
      <div
        ref={editorRef}
        onContextMenu={(e) => setMenuPos(view?.posAtCoords({ x: e.clientX, y: e.clientY }, false) ?? null)}
      >
        <MarkdownEditor
          key={`${docId}:${mode}`}
          text={text}
          extensions={mode === 'source' ? [sourceMode] : [live.extension]}
          placeholder={placeholder}
          onView={setView}
        />
      </div>
    </LayoutMenu>
  )
}
