import {
  blockAt, blocksInRange, joinWithNext, layoutToolbar, MarkdownEditor, MarkdownPreview, rowFromRange, rowInfo, setAlign, setRatios,
  sourceMode, splitRow, wrapRange,
} from '@share-doc/editor'
import { useT } from '@share-doc/i18n'
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuLabel, ContextMenuSeparator, ContextMenuSub,
  ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger,
} from '@share-doc/ui-kit/components/context-menu'
import { cn } from '@share-doc/ui-kit/lib/utils'
import type { EditorView } from '@codemirror/view'
import { AlignCenter, AlignLeft, AlignRight, Code, Columns2, Eye, PanelsLeftRight, PenLine, Rows2, SquareDashed, X } from 'lucide-react'
import { lineToOffset, offsetToLine, previewAnchors } from '../scroll-sync'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Awareness } from 'y-protocols/awareness'
import type * as Y from 'yjs'
import { useEditorOptions, useSlashCommands } from './NotePage'

export type EditorMode = 'source' | 'hybrid' | 'split' | 'preview'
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
    { m: 'split', icon: PanelsLeftRight },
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
  // 有選取範圍、而且右鍵點在選取範圍裡：指令作用在整個選取範圍
  const sel = view?.state.selection.main
  const range = view && sel && !sel.empty && pos !== null && pos >= sel.from && pos <= sel.to ? { from: sel.from, to: sel.to } : null
  const selected = view && range ? blocksInRange(view.state, range.from, range.to) : []
  const block = view && pos !== null ? blockAt(view.state, pos) : null
  const row = view && pos !== null && !range ? rowInfo(view.state, pos) : null
  const run = (f: (v: EditorView, p: number) => unknown) => () => {
    if (view && pos !== null) {
      f(view, pos)
      view.focus()
    }
  }
  const align = (a: 'left' | 'center' | 'right') =>
    run((v, p) => (range && selected.length > 1 ? wrapRange(v, range.from, range.to, a) : setAlign(v, p, a)))
  const presets = row ? (row.columns === 2 ? [[1, 1], [1, 2], [2, 1]] : row.columns === 3 ? [[1, 1, 1], [1, 2, 1], [2, 1, 1]] : [Array(row.columns).fill(1)]) : []
  const aligned = block && block.kind !== 'md' && block.kind !== 'row'
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent className="w-56" data-testid="layout-menu">
        <ContextMenuLabel>
          {t('layout.title')}
          {selected.length > 1 && <span className="ml-2 font-normal text-muted-foreground">{t('layout.selected', { count: selected.length })}</span>}
        </ContextMenuLabel>
        {!block && !selected.length ? (
          <ContextMenuItem disabled>{t('layout.noBlock')}</ContextMenuItem>
        ) : (
          <>
            <ContextMenuItem
              onSelect={run((v, p) => (range ? wrapRange(v, range.from, range.to, 'block') : wrapRange(v, p, p, 'block')))}
              data-testid="layout-block"
            >
              <SquareDashed /> {t('layout.block')}
            </ContextMenuItem>
            <ContextMenuItem onSelect={align('left')} data-testid="layout-left">
              <AlignLeft /> {t('layout.alignLeft')}
            </ContextMenuItem>
            <ContextMenuItem onSelect={align('center')} data-testid="layout-center">
              <AlignCenter /> {t('layout.alignCenter')}
            </ContextMenuItem>
            <ContextMenuItem onSelect={align('right')} data-testid="layout-right">
              <AlignRight /> {t('layout.alignRight')}
            </ContextMenuItem>
            {aligned && !range && (
              <ContextMenuItem onSelect={run((v, p) => setAlign(v, p, null))} data-testid="layout-unalign">
                <X /> {block?.kind === 'block' ? t('layout.unwrapBlock') : t('layout.alignNone')}
              </ContextMenuItem>
            )}
            <ContextMenuSeparator />
            {selected.length > 1 ? (
              <ContextMenuItem onSelect={run((v) => range && rowFromRange(v, range.from, range.to))} data-testid="layout-row-selection">
                <Columns2 /> {t('layout.rowSelection', { count: selected.length })}
              </ContextMenuItem>
            ) : (
              <ContextMenuItem onSelect={run(joinWithNext)} data-testid="layout-join">
                <Columns2 /> {t('layout.joinNext')}
              </ContextMenuItem>
            )}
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

function useToolbar() {
  const t = useT()
  return useMemo(
    () =>
      layoutToolbar({
        selected: (count) => t('layout.selected', { count }),
        block: t('layout.block'),
        left: t('layout.alignLeft'),
        center: t('layout.alignCenter'),
        right: t('layout.alignRight'),
        row: (count) => t('layout.rowN', { count }),
        rowNeedsTwo: t('layout.rowNeedsTwo'),
      }),
    [t],
  )
}

const SPLIT_KEY = 'sd:split-ratio'

/** 分割模式（像 HackMD）：左邊原始碼、右邊即時預覽，捲動同步，中間可以拖曳調整寬度。 */
export function SplitEditor({ docId, text, awareness, placeholder }: { docId: string; text: Y.Text; awareness: Awareness | null; placeholder: string }) {
  const live = useEditorOptions()
  const toolbar = useToolbar()
  const slash = useSlashCommands()
  const value = useText(text)
  const [view, setView] = useState<EditorView | null>(null)
  const [menuPos, setMenuPos] = useState<number | null>(null)
  const preview = useRef<HTMLDivElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const [ratio, setRatio] = useState(() => Number(localStorage.getItem(SPLIT_KEY)) || 0.5)

  // 捲動同步（雙向；正在被另一邊帶著捲動時不回推，避免互相拉扯）
  useEffect(() => {
    const pv = preview.current
    if (!view || !pv) return
    const sc = view.scrollDOM
    let driver: 'editor' | 'preview' | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    const hold = (who: 'editor' | 'preview') => {
      driver = who
      clearTimeout(timer)
      timer = setTimeout(() => (driver = null), 120)
    }
    const atBottom = (el: HTMLElement) => el.scrollTop + el.clientHeight >= el.scrollHeight - 2
    const onEditor = () => {
      if (driver === 'preview') return
      hold('editor')
      const max = pv.scrollHeight - pv.clientHeight
      if (atBottom(sc)) return void (pv.scrollTop = max)
      const top = Math.max(0, sc.scrollTop - view.documentPadding.top)
      const block = view.lineBlockAtHeight(top)
      const line = view.state.doc.lineAt(block.from).number - 1 + (block.height ? (top - block.top) / block.height : 0)
      pv.scrollTop = lineToOffset(previewAnchors(pv), line, max)
    }
    const onPreview = () => {
      if (driver === 'editor') return
      hold('preview')
      if (atBottom(pv)) return void (sc.scrollTop = sc.scrollHeight)
      const line = offsetToLine(previewAnchors(pv), pv.scrollTop)
      const n = Math.min(Math.floor(line) + 1, view.state.doc.lines)
      const block = view.lineBlockAt(view.state.doc.line(n).from)
      sc.scrollTop = block.top + (line - Math.floor(line)) * block.height + view.documentPadding.top
    }
    sc.addEventListener('scroll', onEditor, { passive: true })
    pv.addEventListener('scroll', onPreview, { passive: true })
    return () => {
      clearTimeout(timer)
      sc.removeEventListener('scroll', onEditor)
      pv.removeEventListener('scroll', onPreview)
    }
  }, [view])

  const startDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    const el = e.currentTarget
    el.setPointerCapture(e.pointerId)
    const move = (ev: PointerEvent) => {
      const r = box.current!.getBoundingClientRect()
      setRatio(Math.min(0.8, Math.max(0.2, (ev.clientX - r.left) / r.width)))
    }
    const up = () => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      setRatio((r) => {
        localStorage.setItem(SPLIT_KEY, String(r))
        return r
      })
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
  }

  return (
    <div ref={box} className="flex min-h-0 flex-1 border-t" data-region="split" data-testid="split-view">
      <LayoutMenu view={view} pos={menuPos}>
        <div
          className="min-w-0 overflow-hidden"
          style={{ width: `${ratio * 100}%` }}
          data-testid="split-editor"
          onContextMenu={(e) => setMenuPos(view?.posAtCoords({ x: e.clientX, y: e.clientY }, false) ?? null)}
        >
          <MarkdownEditor key={`${docId}:split`} text={text} awareness={awareness} extensions={[sourceMode, live.source, toolbar, slash]} placeholder={placeholder} onView={setView} className="h-full" />
        </div>
      </LayoutMenu>
      <div
        role="separator"
        aria-orientation="vertical"
        className="w-1.5 shrink-0 cursor-col-resize bg-border/60 hover:bg-primary/40"
        onPointerDown={startDrag}
        data-testid="split-divider"
      />
      <div ref={preview} className="min-w-0 flex-1 overflow-auto" data-testid="split-preview">
        <MarkdownPreview text={value} mountMedia={live.mountMedia} onOpenLink={live.onOpenLink} />
      </div>
    </div>
  )
}

/** 依模式顯示原始碼編輯器、混合模式編輯器或預覽（分割模式見 SplitEditor）。 */
export function ModalEditor({ docId, text, awareness, mode, placeholder, editorRef }: {
  docId: string
  text: Y.Text
  awareness: Awareness | null
  mode: EditorMode
  placeholder: string
  editorRef?: React.Ref<HTMLDivElement>
}) {
  const live = useEditorOptions()
  const toolbar = useToolbar()
  const slash = useSlashCommands()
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
          awareness={awareness}
          extensions={mode === 'source' ? [sourceMode, live.source, toolbar, slash] : [live.extension, toolbar, slash]}
          placeholder={placeholder}
          onView={setView}
        />
      </div>
    </LayoutMenu>
  )
}
