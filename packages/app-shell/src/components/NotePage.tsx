import { EditorView } from '@codemirror/view'
import { useT } from '@share-doc/i18n'
import { ancestors, isInTrash, renameNode, restoreNode, type TreeNode } from '@share-doc/model'
import { Button } from '@share-doc/ui-kit/components/button'
import { useRef } from 'react'
import { Backlinks } from './Backlinks'
import { NoteLabels } from './NoteLabels'
import { useAutoClassify } from '../ai/hooks'
import { AiButton } from './AiChat'
import { CommentsButton, CommentsPanel } from './CommentsPanel'
import { useCommentsUi } from '../comments'
import { ModalEditor, ModeSwitch, SplitEditor, useEditorMode } from './EditorModes'
import { useYDoc } from '../host-context'
import { useIsMobile } from '../mobile'
import { PresenceAvatars, useAwareness } from '../presence'
import { useWorkspace } from '../workspace-context'
import { ShareButton } from './ShareDialog'
import { HistoryButton } from './VersionHistory'
import { useReadOnly } from './SyncPanel'

export function TrashBanner({ node }: { node: TreeNode }) {
  const t = useT()
  const { doc, tree } = useWorkspace()
  const readOnly = useReadOnly()
  if (!isInTrash(tree, node.id)) return null
  return (
    <div className="flex items-center gap-3 bg-destructive/10 px-4 py-2 text-sm text-destructive" data-testid="trash-banner">
      {t('trash.banner')}
      {!readOnly && (
        <Button size="xs" variant="outline" onClick={() => restoreNode(doc, node.id)}>
          {t('trash.restore')}
        </Button>
      )}
    </div>
  )
}

export function Breadcrumbs({ node }: { node: TreeNode }) {
  const { tree } = useWorkspace()
  const path = ancestors(tree, node.id)
  if (!path.length) return null
  return (
    <div className="mx-auto max-w-[820px] px-8 pt-6 text-xs text-muted-foreground max-md:px-4 max-md:pt-3" data-region="breadcrumbs">
      {path.map((p) => p.title).join(' / ')}
    </div>
  )
}

/**
 * 在標題按 Enter 後把焦點交給正文編輯器。要用 CodeMirror 的 view.focus()（同時把游標寫回編輯器記得的位置），
 * 不能直接對 .cm-content 呼叫 DOM 的 focus()：WebKit 會在 focus 時把游標移到開頭，而且可能晚於第一個字才移，
 * 結果第一個字跑到最後面（「被匯出的內容要」）。
 */
function focusEditorIn(container: ParentNode | null | undefined) {
  const content = container?.querySelector<HTMLElement>('.cm-content')
  const view = content && EditorView.findFromDOM(content)
  if (view) view.focus()
  else content?.focus()
}

export function TitleInput({ node, onEnter }: { node: TreeNode; onEnter?: () => void }) {
  const t = useT()
  const { doc } = useWorkspace()
  const readOnly = useReadOnly()
  return (
    <input
      data-testid="note-title"
      readOnly={readOnly}
      autoFocus={!node.title}
      className="sd-note-title w-full bg-transparent text-3xl font-bold outline-none placeholder:text-muted-foreground/60 max-md:text-2xl"
      placeholder={t('note.titlePlaceholder')}
      value={node.title}
      onChange={(e) => renameNode(doc, node.id, e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
          e.preventDefault()
          onEnter?.()
        }
      }}
    />
  )
}

/** 筆記頁右邊的留言面板（打開時）。 */
function SideComments({ node, doc }: { node: TreeNode; doc: import('yjs').Doc | null }) {
  const open = useCommentsUi((s) => !!s.open[node.id])
  const setOpen = useCommentsUi((s) => s.setOpen)
  const readOnly = useReadOnly(node.id)
  const mobile = useIsMobile()
  if (!open || !doc) return null
  return (
    <CommentsPanel
      docId={node.id}
      doc={doc}
      readOnly={readOnly}
      title={node.title.trim()}
      onClose={() => setOpen(node.id, false)}
      // 手機版面：蓋滿畫面（關掉回到正文）
      className={mobile ? 'sd-mobile-sheet overflow-auto px-4 py-3' : 'w-80 shrink-0 overflow-auto border-l px-4 py-3'}
    />
  )
}

export function NotePage({ node }: { node: TreeNode }) {
  const t = useT()
  const doc = useYDoc(node.id)
  const { doc: wsDoc } = useWorkspace()
  useAutoClassify(wsDoc, node.id, doc, useReadOnly())
  const awareness = useAwareness(node.id, doc)
  const editorRef = useRef<HTMLDivElement>(null)
  const [saved, setMode] = useEditorMode(node.id)
  // 手機版面沒有分割模式（放不下左右兩欄）：之前在別的裝置選了分割的筆記用混合模式開，記住的選擇不動
  const mobile = useIsMobile()
  const mode = mobile && saved === 'split' ? 'hybrid' : saved
  if (mode === 'split') {
    // 分割模式：標題列固定，下面左右兩欄各自捲動
    return (
      <div className="flex h-full flex-col" data-region="note" data-testid="note-page" data-doc-id={node.id} data-link-path={node.title.trim()}>
        <TrashBanner node={node} />
        <div className="flex items-center gap-4 px-6 pt-3 pb-2">
          <div className="min-w-0 flex-1">
            <TitleInput node={node} onEnter={() => focusEditorIn(document.querySelector('[data-testid="split-editor"]'))} />
            <NoteLabels nodeId={node.id} />
          </div>
          <CommentsButton docId={node.id} doc={doc} />
          <HistoryButton docId={node.id} text={doc?.getText('body') ?? null} />
          <AiButton />
          <ShareButton node={node} />
          <PresenceAvatars awareness={awareness} />
          <ModeSwitch mode={mode} onChange={setMode} />
        </div>
        <div className="flex min-h-0 flex-1">
          {doc && awareness ? (
            <SplitEditor docId={node.id} text={doc.getText('body')} awareness={awareness} placeholder={t('note.bodyPlaceholder')} />
          ) : (
            <div className="flex-1 p-8 text-muted-foreground">{t('app.loading')}</div>
          )}
          <SideComments node={node} doc={doc} />
        </div>
      </div>
    )
  }
  return (
    <div className="flex h-full flex-col" data-region="note" data-testid="note-page" data-doc-id={node.id} data-link-path={node.title.trim()}>
      <TrashBanner node={node} />
      <div className="flex min-h-0 flex-1">
        <div className="min-h-0 min-w-0 flex-1 overflow-auto">
          <div className="sd-page-tools sticky top-0 z-10 flex items-center justify-end gap-3 bg-background/80 px-4 pt-2 backdrop-blur max-md:flex-wrap max-md:gap-1 max-md:px-2 max-md:pb-1" data-region="page-tools">
            <CommentsButton docId={node.id} doc={doc} />
            <HistoryButton docId={node.id} text={doc?.getText('body') ?? null} />
            <AiButton />
          <ShareButton node={node} />
            <PresenceAvatars awareness={awareness} />
            <ModeSwitch mode={mode} onChange={setMode} />
          </div>
          <Breadcrumbs node={node} />
          <div className="mx-auto max-w-[820px] px-8 pt-4 max-md:px-4 max-md:pt-2">
            <TitleInput node={node} onEnter={() => focusEditorIn(editorRef.current)} />
            <NoteLabels nodeId={node.id} />
          </div>
          <div>
            {doc && awareness ? (
              <ModalEditor docId={node.id} text={doc.getText('body')} awareness={awareness} mode={mode} placeholder={t('note.bodyPlaceholder')} editorRef={editorRef} />
            ) : (
              <div className="p-8 text-muted-foreground">{t('app.loading')}</div>
            )}
          </div>
          <Backlinks node={node} />
        </div>
        <SideComments node={node} doc={doc} />
      </div>
    </div>
  )
}
