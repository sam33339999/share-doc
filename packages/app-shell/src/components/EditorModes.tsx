import {
  blockAt, blocksInRange, embedResizeEdit, imageResizeEdit, joinWithNext, MarkdownEditor, MarkdownPreview, normalizeImageUrl, rowFromRange, rowInfo, rowRatiosEdit, setAlign, setRatios,
  splitRow, wrapRange,
} from '@share-doc/editor'
import { useCommentLines, useCommentSync } from '../comments'
import { useT } from '@share-doc/i18n'
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuLabel, ContextMenuSeparator, ContextMenuSub,
  ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger,
} from '@share-doc/ui-kit/components/context-menu'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { AlignCenter, AlignLeft, AlignRight, Code, Columns2, Eye, PanelsLeftRight, PenLine, Rows2, SquareDashed, X } from 'lucide-react'
import { lineToOffset, offsetToLine, previewAnchors } from '../scroll-sync'
import { useEffect, useRef, useState } from 'react'
import type { Awareness } from 'y-protocols/awareness'
import type * as Y from 'yjs'
import { useEditorSetup, type EditorDisplay } from '../editor-setup'
import { useReadOnly } from './SyncPanel'
import { useCommand } from '../commands'
import { useIsMobile } from '../mobile'
import { matchShortcut } from '../shortcuts'

export const EDITOR_MODES = ['source', 'hybrid', 'split', 'preview'] as const
export type EditorMode = (typeof EDITOR_MODES)[number]

/**
 * 每個模式的編輯器用哪種顯示方式（預覽模式沒有編輯器）。
 * 所有編輯器都經過 EditableMarkdown，編輯功能（`/`、`[[`、貼上檔案、版面工具列和右鍵選單）每個模式都一樣。
 */
export const MODE_EDITOR: Record<EditorMode, EditorDisplay | null> = { source: 'source', hybrid: 'hybrid', split: 'source', preview: null }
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
  const toggle = () => setMode(mode === 'preview' ? lastEdit.current : 'preview')
  // Ctrl+E：在編輯（上一次的編輯模式）和預覽之間切換
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (matchShortcut(e, 'togglePreview')) {
        e.preventDefault()
        toggle()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })
  // 指令面板：切換成其他模式（目前的模式不列）
  useCommand('modeSource', mode !== 'source' && (() => setMode('source')))
  useCommand('modeHybrid', mode !== 'hybrid' && (() => setMode('hybrid')))
  const mobile = useIsMobile()
  useCommand('modeSplit', mode !== 'split' && !mobile && (() => setMode('split')))
  useCommand('modePreview', mode !== 'preview' && (() => setMode('preview')))
  useCommand('togglePreview', toggle)
  return [mode, setMode] as const
}

export function ModeSwitch({ mode, onChange }: { mode: EditorMode; onChange: (m: EditorMode) => void }) {
  const t = useT()
  const icons: Record<EditorMode, typeof Code> = { source: Code, hybrid: PenLine, split: PanelsLeftRight, preview: Eye }
  // 手機版面放不下左右兩欄：沒有分割模式；按鈕只留圖示
  const mobile = useIsMobile()
  const items = EDITOR_MODES.filter((m) => !mobile || m !== 'split').map((m) => ({ m, icon: icons[m] }))
  return (
    <div className="flex shrink-0 items-center rounded-md border p-0.5" role="radiogroup" aria-label={t('mode.label')} title={t('mode.toggleHint')} data-region="mode-switch">
      {items.map(({ m, icon: Icon }) => (
        <button
          key={m}
          role="radio"
          aria-checked={mode === m}
          className={cn('flex items-center gap-1 rounded px-2 py-0.5 text-xs max-md:px-2.5 max-md:py-1.5', mode === m ? 'bg-muted font-medium' : 'text-muted-foreground hover:text-foreground')}
          onClick={() => onChange(m)}
          aria-label={t(`mode.${m}`)}
          data-testid={`mode-${m}`}
        >
          <Icon className="size-3.5 max-md:size-4" />
          <span className="max-md:hidden">{t(`mode.${m}`)}</span>
        </button>
      ))}
    </div>
  )
}

/** Y.Text 的目前內容（預覽模式用；內容改變時重新 render）。 */
/** 預覽裡拖曳並排的欄寬：直接改正文的 `:::row` 那一行（只能檢視的人不能拖）。 */
function useRowResize(docId: string, text: Y.Text) {
  const readOnly = useReadOnly(docId)
  return readOnly
    ? undefined
    : (line: number, ratios: number[]) => {
        const e = rowRatiosEdit(text.toString(), line, ratios)
        if (!e) return
        const apply = () => {
          text.delete(e.from, e.to - e.from)
          text.insert(e.from, e.insert)
        }
        if (text.doc) text.doc.transact(apply)
        else apply()
      }
}

/** 預覽模式（分割模式的右邊也是）拖曳圖片的把手、選大小，寫回原文的 `![說明|寬度](…)`（null = 原尺寸，拿掉大小）。 */
function useImageResize(docId: string, text: Y.Text) {
  const readOnly = useReadOnly(docId)
  return readOnly
    ? undefined
    : (line: number, src: string, nth: number, width: number | null) => {
        const e = imageResizeEdit(text.toString(), line, src, nth, width, normalizeImageUrl)
        if (!e) return
        const apply = () => {
          text.delete(e.from, e.to - e.from)
          text.insert(e.from, e.insert)
        }
        if (text.doc) text.doc.transact(apply)
        else apply()
      }
}

/** 預覽模式（分割模式的右邊也是）拖曳嵌入頁面底部的把手調整高度，寫回原文的 `![[頁面|高度]]`（null = 拿掉高度，回到自動）。 */
function useEmbedResize(docId: string, text: Y.Text) {
  const readOnly = useReadOnly(docId)
  return readOnly
    ? undefined
    : (line: number, target: string, nth: number, height: number | null) => {
        const e = embedResizeEdit(text.toString(), line, target, nth, height)
        if (!e) return
        const apply = () => {
          text.delete(e.from, e.to - e.from)
          text.insert(e.from, e.insert)
        }
        if (text.doc) text.doc.transact(apply)
        else apply()
      }
}

export function useText(text: Y.Text) {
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

const SPLIT_KEY = 'sd:split-ratio'

/** 分割模式（像 HackMD）：左邊原始碼、右邊即時預覽，捲動同步，中間可以拖曳調整寬度。 */
export function SplitEditor({ docId, text, awareness, placeholder }: { docId: string; text: Y.Text; awareness: Awareness | null; placeholder: string }) {
  const { preview: previewOpts } = useEditorSetup()
  const resizeRow = useRowResize(docId, text)
  const resizeImage = useImageResize(docId, text)
  const resizeEmbed = useEmbedResize(docId, text)
  const value = useText(text)
  const commentLines = useCommentLines(text, value)
  const [view, setView] = useState<EditorView | null>(null)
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
      <div className="min-w-0 overflow-hidden" style={{ width: `${ratio * 100}%` }} data-testid="split-editor">
        <EditableMarkdown
          docId={docId}
          text={text}
          awareness={awareness}
          display={MODE_EDITOR.split!}
          placeholder={placeholder}
          onView={setView}
          className="h-full"
        />
      </div>
      <div
        role="separator"
        aria-orientation="vertical"
        className="w-1.5 shrink-0 cursor-col-resize bg-border/60 hover:bg-primary/40"
        onPointerDown={startDrag}
        data-testid="split-divider"
      />
      <div ref={preview} className="min-w-0 flex-1 overflow-auto" data-testid="split-preview">
        <MarkdownPreview
          text={value}
          {...previewOpts}
          onResizeRow={resizeRow}
          onResizeImage={resizeImage}
          onResizeEmbed={resizeEmbed}
          commentLines={commentLines}
        />
      </div>
    </div>
  )
}

const READ_ONLY = [EditorState.readOnly.of(true), EditorView.editable.of(false)]

/**
 * 可以編輯的 Markdown：每個能編輯正文的地方（原始碼、混合、分割模式、資料列正文）都用這個，
 * 編輯功能（`/` 選單、`[[` 自動完成、貼上檔案、版面工具列、右鍵版面選單）才會到處都一樣。
 */
export function EditableMarkdown({ docId, text, awareness, display, placeholder, editorRef, onView, className }: {
  docId: string
  text: Y.Text
  awareness: Awareness | null
  display: EditorDisplay
  placeholder: string
  editorRef?: React.Ref<HTMLDivElement>
  onView?: (view: EditorView | null) => void
  className?: string
}) {
  const { extensions } = useEditorSetup()
  // 只能檢視（viewer）：編輯器唯讀，也沒有右鍵的版面選單。角色改變時重建編輯器
  const readOnly = useReadOnly(docId)
  const [view, setView] = useState<EditorView | null>(null)
  const [menuPos, setMenuPos] = useState<number | null>(null)
  useCommentSync(view, docId, text)
  const editor = (
      <div
        ref={editorRef}
        className={className}
        data-editor-display={display}
        data-readonly={readOnly || undefined}
        onContextMenu={readOnly ? undefined : (e) => setMenuPos(view?.posAtCoords({ x: e.clientX, y: e.clientY }, false) ?? null)}
      >
        <MarkdownEditor
          key={`${docId}:${display}:${readOnly ? 'ro' : 'rw'}`}
          text={text}
          awareness={awareness}
          extensions={readOnly ? [extensions[display], READ_ONLY] : [extensions[display]]}
          placeholder={placeholder}
          onView={(v) => {
            setView(v)
            onView?.(v)
          }}
          className={className}
        />
      </div>
  )
  return readOnly ? editor : <LayoutMenu view={view} pos={menuPos}>{editor}</LayoutMenu>
}

/** 依模式顯示編輯器或預覽（分割模式見 SplitEditor）。 */
export function ModalEditor({ docId, text, awareness, mode, placeholder, editorRef }: {
  docId: string
  text: Y.Text
  awareness: Awareness | null
  mode: Exclude<EditorMode, 'split'>
  placeholder: string
  editorRef?: React.Ref<HTMLDivElement>
}) {
  const { preview } = useEditorSetup()
  const value = useText(text)
  const resizeRow = useRowResize(docId, text)
  const resizeImage = useImageResize(docId, text)
  const resizeEmbed = useEmbedResize(docId, text)
  const commentLines = useCommentLines(text, value)
  const display = MODE_EDITOR[mode]
  if (!display) {
    return <MarkdownPreview text={value} {...preview} onResizeRow={resizeRow} onResizeImage={resizeImage} onResizeEmbed={resizeEmbed} commentLines={commentLines} />
  }
  return <EditableMarkdown docId={docId} text={text} awareness={awareness} display={display} placeholder={placeholder} editorRef={editorRef} />
}
