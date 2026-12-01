import { EditorView } from '@codemirror/view'
import { fileDrop, livePreview, SLASH_COMMANDS, slashCommands, type SlashCommandId, type UploadFile, wikilinkAutocomplete, type WikilinkOptions } from '@share-doc/editor'
import { t as tr, useT } from '@share-doc/i18n'
import { ancestors, findByTitle, formatGifFragment, isInTrash, renameNode, restoreNode, type TreeNode } from '@share-doc/model'
import { Button } from '@share-doc/ui-kit/components/button'
import { useMemo, useRef } from 'react'
import { Backlinks } from './Backlinks'
import { ModalEditor, ModeSwitch, SplitEditor, useEditorMode } from './EditorModes'
import { toast } from 'sonner'
import { createBlobResolver } from '../blob-urls'
import { createMediaMounter, type CopyGifLink } from './MediaEmbed'
import { useHost, useYDoc } from '../host-context'
import { loadRows, openWikiLink } from '../links'
import { PresenceAvatars, useAwareness } from '../presence'
import { useNav } from '../stores'
import { useWorkspace } from '../workspace-context'

export function TrashBanner({ node }: { node: TreeNode }) {
  const t = useT()
  const { doc, tree } = useWorkspace()
  if (!isInTrash(tree, node.id)) return null
  return (
    <div className="flex items-center gap-3 bg-destructive/10 px-4 py-2 text-sm text-destructive" data-testid="trash-banner">
      {t('trash.banner')}
      <Button size="xs" variant="outline" onClick={() => restoreNode(doc, node.id)}>
        {t('trash.restore')}
      </Button>
    </div>
  )
}

export function Breadcrumbs({ node }: { node: TreeNode }) {
  const { tree } = useWorkspace()
  const path = ancestors(tree, node.id)
  if (!path.length) return null
  return (
    <div className="mx-auto max-w-[820px] px-8 pt-6 text-xs text-muted-foreground" data-region="breadcrumbs">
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
  return (
    <input
      data-testid="note-title"
      autoFocus={!node.title}
      className="sd-note-title w-full bg-transparent text-3xl font-bold outline-none placeholder:text-muted-foreground/60"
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

/** `/` 選單（每種編輯模式都用同一個）。 */
export function useSlashCommands() {
  const t = useT()
  return useMemo(
    () =>
      slashCommands({
        commands: Object.fromEntries(SLASH_COMMANDS.map((c) => [c.id, t(`slash.commands.${c.id}`)])) as Record<SlashCommandId, string>,
        sections: { basic: t('slash.sections.basic'), layout: t('slash.sections.layout'), inline: t('slash.sections.inline') },
      }),
    [t],
  )
}

/** 給 live preview 和預覽模式用的選項：圖片、連結、上傳、[[ 自動完成。 */
export function useEditorOptions() {
  const { host, registry } = useHost()
  const ws = useWorkspace()
  const open = useNav((s) => s.open)
  const openRow = useNav((s) => s.openRow)
  const latest = useRef(ws)
  latest.current = ws
  return useMemo(() => {
    const resolveBlob = createBlobResolver(host)
    // GIF 播放器的「複製這個時間點的連結」：連結路徑來自外層的 data-link-path（筆記標題或「資料庫/列」）
    const copyGifLink: CopyGifLink = (el, alt, pos) => {
      const path = el.closest<HTMLElement>('[data-link-path]')?.dataset.linkPath?.trim()
      if (!path) return void toast.error(tr('gif.needTitle'))
      const link = `[[${path}#${formatGifFragment({ name: alt.trim() || null, t: pos.timeMs / 1000 })}]]`
      navigator.clipboard.writeText(link).then(
        () => toast(tr('gif.linkCopied', { link })),
        (e) => toast.error(String(e)),
      )
    }
    const mountMedia = createMediaMounter(host, resolveBlob, copyGifLink)
    const onOpenLink = (target: string, kind: 'url' | 'wikilink', from?: HTMLElement) => {
        if (kind === 'url') {
          if (/^https?:\/\//.test(target)) window.open(target, '_blank', 'noopener')
          return
        }
        const { doc, tree } = latest.current
        void openWikiLink(target, {
          registry,
          workspace: doc,
          tree,
          open,
          openRow,
          onCreated: (title) => toast(tr('note.linkNotFound', { title })),
          from,
        })
    }
    const uploadFile: UploadFile = async (file) => {
      try {
        const ref = await host.putBlob(new Uint8Array(await file.arrayBuffer()), file.type || 'application/octet-stream')
        const name = file.name.replace(/[[\]]/g, '')
        return file.type.startsWith('image/') ? `![${name}](blob:${ref.id})` : `[${name}](blob:${ref.id})`
      } catch (e) {
        toast.error(tr('note.uploadFailed', { message: String(e) }))
        return null
      }
    }
    const links: WikilinkOptions = {
      linkCandidates: () =>
        [...latest.current.tree.values()]
          .filter((n) => n.kind !== 'folder' && n.title.trim() && !isInTrash(latest.current.tree, n.id))
          .map((n) => ({ title: n.title, kind: n.kind === 'database' ? ('database' as const) : ('note' as const) })),
      rowCandidates: async (dbTitle) => {
        const db = findByTitle(latest.current.tree, dbTitle)
        return db?.kind === 'database' ? (await loadRows(registry, db.id)).map((r) => r.title) : []
      },
      linkDetails: { database: tr('links.database'), pickRow: tr('links.pickRow'), row: tr('links.row') },
    }
    const extension = livePreview({
      resolveImage: async (url) => (await resolveBlob(url))?.url ?? null,
      mountMedia,
      onOpenLink,
      uploadFile,
      ...links,
    })
    // 原始碼、分割模式沒有 livePreview：貼上／拖曳檔案和 [[ 自動完成另外掛（混合模式的已經在 livePreview 裡）
    const source = [fileDrop(uploadFile), wikilinkAutocomplete(links)]
    return { extension, source, mountMedia, onOpenLink }
  }, [host, registry, open, openRow])
}

export function NotePage({ node }: { node: TreeNode }) {
  const t = useT()
  const doc = useYDoc(node.id)
  const awareness = useAwareness(node.id, doc)
  const editorRef = useRef<HTMLDivElement>(null)
  const [mode, setMode] = useEditorMode(node.id)
  if (mode === 'split') {
    // 分割模式：標題列固定，下面左右兩欄各自捲動
    return (
      <div className="flex h-full flex-col" data-region="note" data-testid="note-page" data-doc-id={node.id} data-link-path={node.title.trim()}>
        <TrashBanner node={node} />
        <div className="flex items-center gap-4 px-6 pt-3 pb-2">
          <div className="min-w-0 flex-1">
            <TitleInput node={node} onEnter={() => focusEditorIn(document.querySelector('[data-testid="split-editor"]'))} />
          </div>
          <PresenceAvatars awareness={awareness} />
          <ModeSwitch mode={mode} onChange={setMode} />
        </div>
        {doc && awareness ? (
          <SplitEditor docId={node.id} text={doc.getText('body')} awareness={awareness} placeholder={t('note.bodyPlaceholder')} />
        ) : (
          <div className="p-8 text-muted-foreground">{t('app.loading')}</div>
        )}
      </div>
    )
  }
  return (
    <div className="flex h-full flex-col" data-region="note" data-testid="note-page" data-doc-id={node.id} data-link-path={node.title.trim()}>
      <TrashBanner node={node} />
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="sticky top-0 z-10 flex items-center justify-end gap-3 bg-background/80 px-4 pt-2 backdrop-blur">
          <PresenceAvatars awareness={awareness} />
          <ModeSwitch mode={mode} onChange={setMode} />
        </div>
        <Breadcrumbs node={node} />
        <div className="mx-auto max-w-[820px] px-8 pt-4">
          <TitleInput node={node} onEnter={() => focusEditorIn(editorRef.current)} />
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
    </div>
  )
}
