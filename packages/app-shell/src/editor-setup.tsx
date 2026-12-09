// 編輯器的設定集中在這裡：每個能編輯 Markdown 的地方（原始碼、混合、分割模式、資料列正文）都從這裡拿。
//
// 編輯器 = 顯示方式（原始碼 / 混合）+ 編輯功能。編輯功能（`/` 選單、`[[` 自動完成、貼上檔案、選取後的格式、留言和版面工具列、格式快捷鍵、
// 留言的標示和 Ctrl+Alt+M、指令面板要用的「最後有焦點的編輯器」）
// 跟顯示方式無關，全部放在 `editing` 一份清單；加新的編輯功能時加在那裡，所有模式就都有，不會只做到其中一個。
import { cardsMarkdown } from './ai/cards'
import { draftCards } from './components/CardsDialog'
import type { Extension } from '@codemirror/state'
import { keymap } from '@codemirror/view'
import {
  commentHighlights, FORMAT_MARKS, fileDrop, formatKeymap, layoutToolbar, livePreview, SLASH_COMMANDS, slashCommands, sourceMode, TEXT_COLORS, wikilinkAutocomplete,
  type EmbedResizeLabels, type FormatMark, type ImageResizeLabels, type MountEmbed, type SlashCommandId, type TextColorName, type UploadFile, type WikilinkOptions,
} from '@share-doc/editor'
import { t as tr, useT } from '@share-doc/i18n'
import { findByTitle, formatGifFragment, isInTrash } from '@share-doc/model'
import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { createBlobResolver } from './blob-urls'
import { trackEditorFocus } from './commands'
import { docIdOf, startCommentFromView, useCommentsUi } from './comments'
import { SHORTCUTS } from './shortcuts'
import { createEmbedMounter, createTreeStore } from './components/PageEmbed'
import { createMediaMounter, type CopyGifLink } from './components/MediaEmbed'
import { useHost } from './host-context'
import { isBookLink, openBookLink } from './book-notes'
import { loadRows, openWikiLink } from './links'
import { useNav } from './stores'
import { useWorkspace } from './workspace-context'
import { useReadOnly } from './components/SyncPanel'

/** 編輯器怎麼顯示：原始碼（看得到所有 Markdown 標記）或混合（游標不在的地方顯示渲染後的樣子）。 */
export const EDITOR_DISPLAYS = ['source', 'hybrid'] as const
export type EditorDisplay = (typeof EDITOR_DISPLAYS)[number]

/** `/` 選單。 */
function useSlashCommands() {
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

/** 選取文字後浮出來的工具列：文字格式，和選到的區塊的擺放方式。 */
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
        format: {
          marks: Object.fromEntries(FORMAT_MARKS.map((m) => [m, t(`format.${m}`)])) as Record<FormatMark, string>,
          color: t('format.color'),
          colors: Object.fromEntries(TEXT_COLORS.map((c) => [c.name, t(`format.colors.${c.name}`)])) as Record<TextColorName, string>,
          defaultColor: t('format.defaultColor'),
          clear: t('format.clear'),
        },
        comment: { label: t('comments.add'), run: (view, from, to) => void startCommentFromView(view, from, to) },
        // 用 AI 把選取的文字出成複習卡片：確定之後加在選取的那一段下面（一張一個清單項目）
        cards: {
          label: t('review.ai.fromSelection'),
          run: (view, from, to) =>
            draftCards({
              text: view.state.sliceDoc(from, to),
              save: (cards) => {
                if (!view.dom.isConnected) throw new Error(t('ai.chat.noEditor'))
                const line = view.state.doc.lineAt(Math.min(view.state.selection.main.to, view.state.doc.length))
                const next = line.number < view.state.doc.lines ? view.state.doc.line(line.number + 1).text : ''
                view.dispatch({ changes: { from: line.to, insert: `\n\n${cardsMarkdown(cards)}${next.trim() ? '\n' : ''}` } })
                return t('review.ai.saved', { count: cards.length })
              },
            }),
        },
      }),
    [t],
  )
}

export interface EditorSetup {
  /** 每種顯示方式的完整 extension（顯示方式 + 共用的編輯功能）。 */
  extensions: Record<EditorDisplay, Extension>
  /** 預覽（預覽模式、分割模式右邊）用的選項：跟混合模式一樣能點連結、播 GIF。 */
  preview: {
    mountMedia: ReturnType<typeof createMediaMounter>
    mountEmbed: MountEmbed
    embedResizeLabels: EmbedResizeLabels
    imageResizeLabels: ImageResizeLabels
    onOpenLink: (target: string, kind: 'url' | 'wikilink', from?: HTMLElement) => void
  }
}

/** 留言：範圍的標示（點了打開那個討論串）、Ctrl+Alt+M 留言。唯讀的編輯器快捷鍵不作用（工具列本來就不出現）。 */
const comments: Extension = [
  commentHighlights({
    onOpen: (view, id) => {
      const docId = docIdOf(view)
      if (docId) useCommentsUi.getState().focusThread(docId, id)
    },
  }),
  keymap.of([
    {
      key: SHORTCUTS.comment.keys[0],
      run: (view) => {
        if (view.state.readOnly) return false
        const { from, to } = view.state.selection.main
        return startCommentFromView(view, from, to)
      },
    },
  ]),
]

export function useEditorSetup(): EditorSetup {
  const hostValue = useHost()
  const { host, registry } = hostValue
  const ws = useWorkspace()
  // 嵌入的頁面掛在另一個 React root，檔案樹用訂閱的方式交給它
  const [treeStore] = useState(() => createTreeStore(ws.tree))
  useEffect(() => treeStore.set(ws.tree), [treeStore, ws.tree])
  const open = useNav((s) => s.open)
  const openRow = useNav((s) => s.openRow)
  const slash = useSlashCommands()
  const toolbar = useToolbar()
  const latest = useRef(ws)
  latest.current = ws
  // 只能檢視：點到不存在的 [[連結]] 不建立新筆記（用 ref，角色改變不用重建編輯器設定）
  const readOnly = useRef(false)
  readOnly.current = useReadOnly()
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
    const mountEmbed = createEmbedMounter(hostValue, treeStore, {
      mountMedia,
      onOpenLink: (...a) => onOpenLink(...a),
      workspace: () => latest.current.doc,
      openRow,
    })
    const embedResizeLabels: EmbedResizeLabels = {
      hint: tr('embed.resizeHint'),
      height: tr('embed.height'),
      auto: tr('embed.auto'),
      small: tr('imageSize.small'),
      medium: tr('imageSize.medium'),
      large: tr('imageSize.large'),
    }
    const imageResizeLabels: ImageResizeLabels = {
      hint: tr('imageSize.hint'),
      small: tr('imageSize.small'),
      medium: tr('imageSize.medium'),
      large: tr('imageSize.large'),
      original: tr('imageSize.original'),
    }
    const onOpenLink = (target: string, kind: 'url' | 'wikilink', from?: HTMLElement) => {
      if (kind === 'url') {
        if (/^https?:\/\//.test(target)) window.open(target, '_blank', 'noopener')
        // 摘錄附的「連回書裡的位置」：書只在桌面版的書架上
        else if (isBookLink(target)) {
          if (host.platform === 'desktop') void openBookLink(target, { open, openRow })
          else toast(tr('books.desktopOnly'))
        }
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
        readOnly: readOnly.current,
        onMissing: (title) => toast(tr('note.linkMissing', { title })),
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
          .map((n) => ({ title: n.title, kind: n.kind === 'database' || n.kind === 'html' ? n.kind : ('note' as const) })),
      rowCandidates: async (dbTitle) => {
        const db = findByTitle(latest.current.tree, dbTitle)
        return db?.kind === 'database' ? (await loadRows(registry, db.id)).map((r) => r.title) : []
      },
      linkDetails: { database: tr('links.database'), pickRow: tr('links.pickRow'), row: tr('links.row'), html: tr('links.html') },
    }

    // 編輯功能：每種顯示方式都一樣。新的編輯功能加在這裡。
    // trackEditorFocus：指令面板（Ctrl+K）的插入、格式、留言對最後一個有焦點的編輯器做
    const editing: Extension = [fileDrop(uploadFile), wikilinkAutocomplete(links), slash, toolbar, formatKeymap, comments, trackEditorFocus]
    const display: Record<EditorDisplay, Extension> = {
      source: sourceMode,
      hybrid: livePreview({ resolveImage: async (url) => (await resolveBlob(url))?.url ?? null, mountMedia, mountEmbed, embedResizeLabels, imageResizeLabels, onOpenLink }),
    }
    return {
      extensions: { source: [display.source, editing], hybrid: [display.hybrid, editing] },
      preview: { mountMedia, mountEmbed, embedResizeLabels, imageResizeLabels, onOpenLink },
    }
  }, [hostValue, host, registry, treeStore, open, openRow, slash, toolbar])
}
