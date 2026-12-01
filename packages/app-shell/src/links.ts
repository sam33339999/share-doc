// `[[連結]]` 在 UI 端的共用工具：讀資料庫的列、打開連結、改名時改寫別人的連結。
import type { DocRegistry, Host } from '@share-doc/host-api'
import { EditorView } from '@codemirror/view'
import { GIF_SEEK_EVENT, type GifSeek } from '@share-doc/media/timeline'
import {
  addRow, applyTextChanges, createNode, findByTitle, linkRewrites, normalizeTitle, parseGifFragment, resolveLinkPath, rowsOf, splitTarget,
  type GifFragment, type RowRef, type TreeNode,
} from '@share-doc/model'
import { useEffect, useState } from 'react'
import type * as Y from 'yjs'
import { useYDoc } from './host-context'

/** 讀某個資料庫目前的列（打開它的 Doc，用完就放掉）。 */
export async function loadRows(registry: DocRegistry, dbId: string): Promise<RowRef[]> {
  const doc = await registry.acquire(dbId)
  try {
    return rowsOf(doc)
  } finally {
    registry.release(dbId)
  }
}

export interface OpenLinkDeps {
  registry: DocRegistry
  workspace: Y.Doc
  tree: Map<string, TreeNode>
  open: (id: string) => void
  openRow: (dbId: string, rowId: string) => void
  /** 連結的目標不存在、幫使用者建立了新的筆記或資料列。 */
  onCreated: (title: string) => void
  /** 被點的連結元素（`[[#t=2.5]]` 連到同一篇時用來找出是哪一篇）。 */
  from?: HTMLElement
  /** 只能檢視：目標不存在時不建立，改成呼叫 onMissing。 */
  readOnly?: boolean
  onMissing?: (title: string) => void
}

/**
 * 點 `[[連結]]`：筆記、資料庫、資料列；不存在時建立新的筆記（或在那個資料庫新增一列）。
 * 有 GIF 時間點（`#t=2.5`、`#frame=3`、`#seg=2`、`#名稱&t=…`）時，打開後跳到那個 GIF 的那個位置。
 */
export async function openWikiLink(target: string, d: OpenLinkDeps) {
  // 標題本身有 # 的（「C#」）完全相同時優先，否則 # 後面是片段
  const whole = findByTitle(d.tree, target)
  if (whole) return d.open(whole.id)
  const { path, fragment } = splitTarget(target)
  const gif = parseGifFragment(fragment)
  const title = path.trim()
  if (!title) {
    // [[#t=2.5]]：同一篇
    const docId = d.from?.closest<HTMLElement>('[data-doc-id]')?.dataset.docId
    if (docId && gif) seekGif(docId, gif)
    return
  }
  const r = await resolveLinkPath(d.tree, title, (id) => loadRows(d.registry, id))
  switch (r.kind) {
    case 'node':
      d.open(r.node.id)
      if (gif) seekGif(r.node.id, gif)
      return
    case 'row':
      d.openRow(r.dbId, r.rowId)
      if (gif) seekGif(r.rowId, gif)
      return
    case 'missing-row': {
      if (d.readOnly) return d.onMissing?.(title)
      const doc = await d.registry.acquire(r.dbId)
      try {
        const rowId = addRow(doc, { title: r.rowTitle })
        d.openRow(r.dbId, rowId)
      } finally {
        d.registry.release(r.dbId)
      }
      return d.onCreated(title)
    }
    case 'missing':
      if (d.readOnly) return d.onMissing?.(title)
      d.open(createNode(d.workspace, { kind: 'note', title }))
      return d.onCreated(title)
  }
}

/**
 * 改名之後，把連到舊路徑的 `[[舊路徑]]` 改成新路徑（保留 #片段 和 |顯示文字）。
 * 用 Rust 的反向連結索引找出有連結的筆記和資料列，只打開那些文件。回傳改了幾篇。
 */
export async function rewriteLinks(host: Host, registry: DocRegistry, renames: { from: string; to: string }[]): Promise<number> {
  const todo = renames.filter((r) => r.from.trim() && r.to.trim() && r.from.trim() !== r.to.trim())
  if (!todo.length) return 0
  await registry.flush() // 索引要包含剛打的字
  const changed = new Set<string>()
  for (const { from, to } of todo) {
    for (const b of await host.backlinks(from)) {
      const doc = await registry.acquire(b.id)
      try {
        const text = doc.getText('body')
        const changes = linkRewrites(text.toString(), from, to)
        if (changes.length) {
          applyTextChanges(text, changes)
          changed.add(b.id)
        }
      } finally {
        registry.release(b.id)
      }
    }
  }
  await registry.flush()
  return changed.size
}

/** 節點改名前，它是不是 `[[舊標題]]` 實際會連到的那個（沒有被更早建立的同名節點蓋掉）。 */
export function wasLinkTarget(tree: Map<string, TreeNode>, id: string, oldTitle: string): boolean {
  const node = tree.get(id)
  if (!node || node.kind === 'folder' || !oldTitle.trim()) return false
  const other = findByTitle(new Map([...tree].filter(([k]) => k !== id)), oldTitle)
  return !other || other.created > node.created
}

/** 某個資料庫的列（依列順序），資料庫有變動就更新；還沒載入時是 null。 */
export function useDbRows(dbId: string): RowRef[] | null {
  const doc = useYDoc(dbId)
  const [rows, setRows] = useState<RowRef[] | null>(null)
  useEffect(() => {
    if (!doc) return
    const update = () => setRows(rowsOf(doc))
    update()
    doc.on('update', update)
    return () => doc.off('update', update)
  }, [doc])
  return rows
}

/** GIF 時間點連結要等的最久時間（頁面切換、GIF 解碼）。 */
const SEEK_TIMEOUT_MS = 6000

/**
 * 跳到某篇（`[data-doc-id]`）裡某個 GIF 的某個位置：有名稱時找替代文字相同的，沒有就是第一個。
 * 頁面剛打開時播放器還沒出現，所以每 100ms 找一次；GIF 在編輯器看不到的地方時（CodeMirror 只畫看得到的部分），
 * 先把編輯器捲到那張圖。找到後捲到畫面中間，播放器會暫停在那個位置。
 */
export function seekGif(docId: string, f: GifFragment) {
  const started = Date.now()
  const want = f.name ? normalizeTitle(f.name) : null
  const detail: GifSeek = { t: f.t, frame: f.frame, seg: f.seg }
  let scrolled = false
  const attempt = () => {
    const container = document.querySelector<HTMLElement>(`[data-doc-id="${CSS.escape(docId)}"]`)
    const players = container ? [...container.querySelectorAll<HTMLElement>('[data-gif-player]')] : []
    const named = want ? players.find((p) => normalizeTitle(p.dataset.gifName ?? '') === want) : players[0]
    const timedOut = Date.now() - started > SEEK_TIMEOUT_MS
    // 指定的名稱找不到：時間到了就退而求其次，用第一個
    const player = named ?? (timedOut ? players[0] : undefined)
    if (player) {
      player.scrollIntoView({ block: 'center' })
      player.dispatchEvent(new CustomEvent(GIF_SEEK_EVENT, { detail }))
      return
    }
    if (timedOut) return
    if (container && !scrolled && Date.now() - started > 300) scrolled = scrollEditorToGif(container, f.name)
    setTimeout(attempt, 100)
  }
  attempt()
}

/** 把容器裡的編輯器捲到那張 GIF（有名稱時找 `![名稱](`，沒有就找第一個 .gif 的圖，再沒有就第一張圖）。 */
function scrollEditorToGif(container: HTMLElement, name: string | null): boolean {
  const content = container.querySelector<HTMLElement>('.cm-content')
  const view = content && EditorView.findFromDOM(content)
  if (!view) return false
  const text = view.state.doc.toString()
  const embeds = [...text.matchAll(/!\[([^\]\n]*)\]\(blob:/g)]
  const hit = name
    ? embeds.find((m) => normalizeTitle(m[1]!) === normalizeTitle(name))
    : (embeds.find((m) => /\.gif$/i.test(m[1]!.trim())) ?? embeds[0])
  if (!hit) return false
  view.dispatch({ effects: EditorView.scrollIntoView(hit.index!, { y: 'center' }) })
  return true
}
