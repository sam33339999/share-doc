// MCP 工具的實作：讀寫筆記、資料庫。全部透過 Yjs 文件操作（跟 App 用同一套 model 函式），
// 改動經過 Relay 即時出現在 App 裡。回傳給模型的都是純文字。
import type { TreeNode } from '@share-doc/model'
import {
  addOption, addPerson, addProp, addRow, children, createNode, DEFAULT_VIEW, fileEntries, findRowByTitle, initDatabase, isInTrash, readPeople,
  readProps, readRow, readTree, readViews, resolveLinkPath, rowLinkPath, rowsMap, rowsOf, setCell, TITLE_PROP, type PropDef, type PropType,
  addReply, addThread, findMentions, participantsOf, readThreads, recordComment, setResolved, type CommentAuthor,
  accountsOf, personForMember, recordAssignment,
  addLabel, addNodeLabel, nodesWithLabel, readLabels, readNodeLabels, removeNodeLabel,
  isSiteText, isSiteVendor, normalizeSitePath, readSite,
} from '@share-doc/model'
import zhTW from '@share-doc/i18n/locales/zh-TW.json'
import type * as Y from 'yjs'
import { ImageError, loadImage } from './images'
import type { Session } from './session'
import { deleteText, typeText } from './typing'

/** 找到的目標：檔案樹裡的節點，或資料庫裡的一列。 */
export type Target = { kind: 'node'; node: TreeNode } | { kind: 'row'; db: TreeNode; rowId: string; title: string }

export class ToolError extends Error {}

const KIND_LABEL: Record<TreeNode['kind'], string> = { folder: '資料夾', note: '筆記', database: '資料庫', html: 'HTML 頁面' }

/** 有正文（`body`）、可以用 edit_page 改的頁面。 */
const HAS_BODY: ReadonlySet<TreeNode['kind']> = new Set(['note', 'html'])

/** 可以用 MCP 新增的欄位類型（rollup 要在 App 裡設定）。 */
export const CREATABLE_TYPES = ['text', 'number', 'select', 'multi_select', 'date', 'checkbox', 'url', 'person', 'image', 'file', 'relation', 'formula'] as const

/** create_database、add_property 的一個欄位。 */
export interface PropInput {
  name: string
  type: (typeof CREATABLE_TYPES)[number]
  options?: string[]
  target?: string
  formula?: string
}

/** read_page_file 一次最多回傳多少字。 */
const FILE_MAX_CHARS = 60_000

const fileSize = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`)

const DATE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2})?$/

export class Tools {
  constructor(private readonly s: Session) {}

  /** 寫入前檢查：不能寫時直接告訴模型，不要寫了才被 Relay 擋下。不給 docId = 新增頁面（要動到檔案樹）。 */
  private writable(docId?: string) {
    if (this.s.canWrite(docId)) return
    if (docId === undefined && this.s.guest) throw new ToolError('你是訪客（只有分享給你的頁面），不能新增頁面。可以修改分享給你、而且權限是可編輯的頁面。')
    throw new ToolError('你只能檢視這個頁面，不能修改。請工作區的擁有者把權限改成可編輯。')
  }

  private get typing() {
    return { delayMs: this.s.opts.typingMs }
  }

  /** 檔案樹；訪客的是空的，改用分享給他的頁面。 */
  private async tree() {
    const tree = readTree(this.s.workspace)
    for (const n of await this.s.sharedNodes()) if (!tree.has(n.id)) tree.set(n.id, n)
    return tree
  }

  // ── 找頁面 ──

  /** ID、標題、或「資料庫/列」。 */
  async resolve(ref: string): Promise<Target> {
    const tree = await this.tree()
    const want = ref.trim()
    const byId = tree.get(want)
    if (byId) return { kind: 'node', node: byId }
    const r = await resolveLinkPath(tree, want, (dbId) => this.s.withDoc(dbId, rowsOf))
    if (r.kind === 'node') return r
    if (r.kind === 'row') {
      const db = tree.get(r.dbId)!
      const title = await this.s.withDoc(r.dbId, (d) => String(readRow(d, r.rowId)?.[TITLE_PROP] ?? ''))
      return { kind: 'row', db, rowId: r.rowId, title }
    }
    // 資料列的 ID
    for (const db of tree.values()) {
      if (db.kind !== 'database' || isInTrash(tree, db.id)) continue
      const title = await this.s.withDoc(db.id, (d) => (rowsMap(d).has(want) ? String(readRow(d, want)?.[TITLE_PROP] ?? '') : null))
      if (title !== null) return { kind: 'row', db, rowId: want, title }
    }
    throw new ToolError(`找不到「${ref}」。先用 list_pages 或 search 找到正確的標題或 ID。`)
  }

  private async resolveKind(ref: string, kind: TreeNode['kind']): Promise<TreeNode> {
    const t = await this.resolve(ref)
    if (t.kind !== 'node' || t.node.kind !== kind) throw new ToolError(`「${ref}」不是${KIND_LABEL[kind]}。`)
    return t.node
  }

  private label(t: Target) {
    return t.kind === 'row' ? `「${rowLinkPath(t.db.title, t.title)}」` : `「${t.node.title || '未命名'}」`
  }

  // ── 讀 ──

  async listPages(): Promise<string> {
    const tree = await this.tree()
    const lines: string[] = []
    const walk = (parent: string, depth: number) => {
      for (const n of children(tree, parent)) {
        lines.push(`${'  '.repeat(depth)}- [${KIND_LABEL[n.kind]}] ${n.title || '未命名'}  (id: ${n.id})`)
        if (n.kind === 'folder') walk(n.id, depth + 1)
      }
    }
    walk('', 0)
    return lines.length ? lines.join('\n') : '（工作區是空的）'
  }

  async readPage(ref: string): Promise<string> {
    const t = await this.resolve(ref)
    if (t.kind === 'row') {
      const props = await this.rowProps(t.db, t.rowId)
      const body = await this.s.withDoc(t.rowId, (d) => d.getText('body').toString())
      return [`# ${t.title || '未命名'}`, `資料列 · 資料庫「${t.db.title}」 · id: ${t.rowId}${await this.commentNote(t.rowId)}`, '', props, '', body || '（正文是空的）'].join('\n')
    }
    const n = t.node
    if (n.kind === 'folder') return `# ${n.title}\n資料夾 · id: ${n.id}\n\n${children(await this.tree(), n.id).map((c) => `- [${KIND_LABEL[c.kind]}] ${c.title} (id: ${c.id})`).join('\n') || '（空的）'}`
    if (n.kind === 'database') return this.readDatabase(n.id)
    const body = await this.s.withDoc(n.id, (d) => d.getText('body').toString())
    if (n.kind === 'html') {
      // 原始碼放在 code fence 裡；fence 比內容裡最長的連續反引號再多一個，內容裡有 ``` 也不會被截斷
      const fence = '`'.repeat(Math.max(3, ...[...body.matchAll(/`+/g)].map((m) => m[0].length + 1)))
      const site = await this.s.withDoc(n.id, readSite)
      // 附帶的檔案（上傳的 zip）只列路徑和大小：函式庫動輒上 MB，要看哪個檔案再用 read_page_file 讀
      const files = site
        ? [
            '',
            `這一頁附帶 ${Object.keys(site.files).length} 個檔案（上傳的 zip；上面的原始碼是入口 ${site.entry}，裡面的相對路徑指到這些檔案）。用 read_page_file 讀某一個檔案的內容：`,
            ...Object.entries(site.files).sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, f]) => `- ${path}（${fileSize(f.size)}${isSiteVendor(path, f.size) ? '，函式庫' : ''}${isSiteText(path) ? '' : '，不是文字檔'}）`),
          ]
        : []
      return [`# ${n.title || '未命名'}`, `HTML 頁面 · id: ${n.id}`, '', body ? `${fence}html\n${body}\n${fence}` : '（還沒有內容）', ...files].join('\n')
    }
    return [`# ${n.title || '未命名'}`, `筆記 · id: ${n.id}${await this.commentNote(n.id)}${this.labelNote(n.id)}`, '', body || '（正文是空的）'].join('\n')
  }

  /** HTML 頁面附帶的檔案（上傳的 zip）裡的一個文字檔。 */
  async readPageFile(input: { page: string; path: string; offset?: number }): Promise<string> {
    const n = await this.resolveKind(input.page, 'html')
    const site = await this.s.withDoc(n.id, readSite)
    if (!site) throw new ToolError(`HTML 頁面「${n.title}」沒有附帶的檔案，原始碼用 read_page 讀。`)
    const path = normalizeSitePath(input.path) ?? ''
    if (path === site.entry) throw new ToolError(`${path} 是入口，它的內容就是這一頁的原始碼，用 read_page 讀、用 edit_page 改。`)
    const f = site.files[path]
    if (!f) throw new ToolError(`這一頁沒有「${input.path}」這個檔案。用 read_page 看有哪些檔案。`)
    if (!isSiteText(path)) throw new ToolError(`${path} 不是文字檔（${f.mime}，${fileSize(f.size)}），不能讀內容。`)
    const blob = await this.s.host.getBlob(f.id)
    if (!blob) throw new ToolError(`${path} 的內容還沒同步過來，稍後再試。`)
    const text = new TextDecoder().decode(blob.data)
    const from = Math.max(0, Math.min(input.offset ?? 0, text.length))
    const part = text.slice(from, from + FILE_MAX_CHARS)
    const fence = '`'.repeat(Math.max(3, ...[...part.matchAll(/`+/g)].map((m) => m[0].length + 1)))
    const more = from + part.length < text.length ? `\n（只顯示第 ${from}–${from + part.length} 個字，全部 ${text.length} 個字；要看後面的，offset 給 ${from + part.length}）` : ''
    return [`${path} · HTML 頁面「${n.title}」附帶的檔案 · ${fileSize(f.size)}（唯讀：要改這個檔案，請使用者重新上傳 zip）`, '', `${fence}\n${part}\n${fence}${more}`].join('\n')
  }

  /** 筆記貼著的標籤（read_page 的第二行）。 */
  private labelNote(id: string): string {
    const labels = readLabels(this.s.workspace)
    const mine = readNodeLabels(this.s.workspace, id, new Set(labels.map((l) => l.id)))
    const names = labels.filter((l) => mine.labels.has(l.id)).map((l) => l.name)
    return names.length ? ` · 標籤：${names.join('、')}` : ''
  }

  // ── 標籤 ──

  async listLabels(): Promise<string> {
    const labels = readLabels(this.s.workspace)
    if (!labels.length) return '這個工作區還沒有標籤。可以用 set_labels 直接貼上新的標籤名稱（會自動新增）。'
    return labels
      .map((l) => `- ${l.name}（${nodesWithLabel(this.s.workspace, l.id).length} 篇）${l.description ? `：${l.description}` : ''}`)
      .join('\n')
  }

  async setLabels(input: { page: string; add?: string[]; remove?: string[] }): Promise<string> {
    const t = await this.resolve(input.page)
    if (t.kind !== 'node' || t.node.kind !== 'note') throw new ToolError(`只有筆記可以貼標籤，${this.label(t)}不是筆記。`)
    this.writable()
    const add = (input.add ?? []).map((x) => x.trim()).filter(Boolean)
    const remove = (input.remove ?? []).map((x) => x.trim()).filter(Boolean)
    if (!add.length && !remove.length) throw new ToolError('add 和 remove 都是空的。')
    const ws = this.s.workspace
    const find = (name: string) => readLabels(ws).find((l) => l.name.trim().toLocaleLowerCase() === name.toLocaleLowerCase())
    const missing: string[] = []
    ws.transact(() => {
      for (const name of add) addNodeLabel(ws, t.node.id, find(name)?.id ?? addLabel(ws, { name }))
      for (const name of remove) {
        const l = find(name)
        if (l) removeNodeLabel(ws, t.node.id, l.id)
        else missing.push(name)
      }
    })
    await this.s.flush()
    const now = this.labelNote(t.node.id).replace(/^ · /, '') || '沒有標籤'
    return [`已更新${this.label(t)}的標籤。目前${now}。`, ...(missing.length ? [`找不到這些標籤（沒有拿掉）：${missing.join('、')}`] : [])].join('\n')
  }

  async search(query: string, limit = 20): Promise<string> {
    await this.s.flush()
    const hits = await this.s.host.search(query, limit)
    if (!hits.length) return `沒有符合「${query}」的結果。`
    const tree = await this.tree()
    return hits
      .map((h) => {
        const where = h.dbId ? `資料庫「${tree.get(h.dbId)?.title ?? h.dbId}」的資料列` : h.kind
        return `- ${h.title || '未命名'}（${where}, id: ${h.id}）\n  ${h.snippet.replace(/\s+/g, ' ').trim()}`
      })
      .join('\n')
  }

  async backlinks(ref: string): Promise<string> {
    const t = await this.resolve(ref)
    await this.s.flush()
    const title = t.kind === 'row' ? rowLinkPath(t.db.title, t.title) : t.node.title
    const links = await this.s.host.backlinks(title)
    if (!links.length) return `沒有其他頁面連到${this.label(t)}。`
    return links.map((l) => `- ${l.title}（id: ${l.id}）\n${l.lines.map((x) => `  > ${x}`).join('\n')}`).join('\n')
  }

  // ── 寫筆記 ──

  async createPage(input: { title: string; content?: string; parent?: string }): Promise<string> {
    this.writable()
    const parent = input.parent ? (await this.resolveKind(input.parent, 'folder')).id : ''
    const id = createNode(this.s.workspace, { kind: 'note', title: input.title.trim(), parent })
    if (input.content) {
      const { doc, awareness } = await this.s.editing(id)
      await typeText(doc.getText('body'), 0, input.content, awareness, this.typing)
    }
    await this.s.flush()
    return `已建立筆記「${input.title.trim()}」（id: ${id}）。`
  }

  /** 建立 HTML 頁面：內容是完整的 HTML（App 放在沙盒裡顯示）。 */
  async createHtmlPage(input: { title: string; html: string; parent?: string }): Promise<string> {
    this.writable()
    if (!input.html.trim()) throw new ToolError('html 是空的。請給完整的 HTML（可以包含 <style> 和 <script>）。')
    const parent = input.parent ? (await this.resolveKind(input.parent, 'folder')).id : ''
    const id = createNode(this.s.workspace, { kind: 'html', title: input.title.trim(), parent })
    const { doc, awareness } = await this.s.editing(id)
    await typeText(doc.getText('body'), 0, input.html, awareness, this.typing)
    await this.s.flush()
    const notes = htmlWarnings(input.html)
    return [`已建立 HTML 頁面「${input.title.trim()}」（id: ${id}，${Array.from(input.html).length} 字）。之後可以用 edit_page 修改原始碼。`, ...notes].join('\n')
  }

  /**
   * 改正文：append / prepend 加在頭尾（自動空一行）；insert_after / insert_before / replace 以 anchor 定位，
   * anchor 必須在正文裡剛好出現一次；set 整篇換掉。
   */
  async editPage(input: { page: string; action: 'append' | 'prepend' | 'insert_after' | 'insert_before' | 'replace' | 'set'; text: string; anchor?: string }): Promise<string> {
    const t = await this.resolve(input.page)
    if (t.kind === 'node' && !HAS_BODY.has(t.node.kind)) throw new ToolError(`${this.label(t)}是${KIND_LABEL[t.node.kind]}，沒有正文可以改。資料庫請用 add_row / update_row。`)
    const docId = t.kind === 'row' ? t.rowId : t.node.id
    this.writable(docId)
    const { doc, awareness } = await this.s.editing(docId)
    const body = doc.getText('body')
    const current = body.toString()
    const find = () => {
      const anchor = input.anchor ?? ''
      if (!anchor) throw new ToolError(`${input.action} 需要 anchor（正文裡要定位的那段文字）。`)
      const first = current.indexOf(anchor)
      if (first < 0) throw new ToolError(`在${this.label(t)}找不到 anchor：「${anchor}」。先用 read_page 確認正文。`)
      const count = current.split(anchor).length - 1
      if (count > 1) throw new ToolError(`anchor「${anchor}」在${this.label(t)}出現了 ${count} 次，請給更長、只出現一次的一段文字。`)
      return { from: first, to: first + anchor.length }
    }
    let text = input.text
    switch (input.action) {
      case 'append': {
        const sep = !current ? '' : current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n'
        await typeText(body, body.length, sep + text, awareness, this.typing)
        break
      }
      case 'prepend': {
        if (current && !text.endsWith('\n\n')) text += text.endsWith('\n') ? '\n' : '\n\n'
        await typeText(body, 0, text, awareness, this.typing)
        break
      }
      case 'insert_after':
        await typeText(body, find().to, text, awareness, this.typing)
        break
      case 'insert_before':
        await typeText(body, find().from, text, awareness, this.typing)
        break
      case 'replace': {
        const { from, to } = find()
        await deleteText(body, from, to, awareness, this.typing)
        await typeText(body, from, text, awareness, this.typing)
        break
      }
      case 'set':
        await deleteText(body, 0, body.length, awareness, this.typing)
        await typeText(body, 0, text, awareness, this.typing)
        break
    }
    await this.s.flush()
    return `已更新${this.label(t)}（${input.action}，${Array.from(input.text).length} 字）。`
  }

  // ── 留言 ──

  /** 留言的作者：MCP 顯示的名稱 + Relay 帳號的 ID（App 的「自己寫的」、通知用）。 */
  private async author(): Promise<CommentAuthor> {
    let id = ''
    try {
      const c = await this.s.host.getSyncConfig()
      id = (c ? await this.s.host.relayAccount(c.url) : null)?.id ?? ''
    } catch {
      /* 拿不到帳號就只有名稱 */
    }
    return { id, name: this.s.opts.user.name }
  }

  /**
   * 留言後寫一筆通知（被 @ 的成員、這個討論串之前留過言的人），跟 App 一樣（model/activity.ts）。
   * 訪客、只能檢視的人寫不進 Workspace Doc，就不寫；拿不到成員清單時只通知參與過的人。
   */
  private async notify(t: Target, docId: string, kind: 'comment' | 'reply', threadId: string, messageId: string, text: string, participants: string[], author: CommentAuthor) {
    if (!author.id || !this.s.canWrite()) return
    const members = await this.members()
    const page = t.kind === 'row' ? rowLinkPath(t.db.title, t.title) : t.node.title.trim()
    recordComment(this.s.workspace, {
      kind, docId, dbId: t.kind === 'row' ? t.db.id : undefined, page, threadId, messageId, author, text,
      mentions: findMentions(text, members).map((m) => m.userId), participants,
    })
  }

  /** 工作區的成員（`@`、人員欄位用）；沒有同步、拿不到時是空的。 */
  private async members(): Promise<{ userId: string; name: string; email?: string }[]> {
    try {
      const c = await this.s.host.getSyncConfig()
      const r = c ? await this.s.host.relayCall<{ userId: string; name: string; email?: string }[]>(c.url, 'GET', `/api/rooms/${encodeURIComponent(c.room)}/members`) : null
      return r?.ok ? r.data : []
    } catch {
      return []
    }
  }

  /**
   * 人員欄位加了人之後，通知連到帳號的那些人（跟 App 的 useAssignmentNotifications 一樣，model/activity.ts）。
   * `before`：修改前的列（新增的列是 null）。
   */
  private async notifyAssigned(db: TreeNode, doc: Y.Doc, rowId: string, before: Record<string, unknown> | null) {
    const author = await this.author()
    if (!author.id || !this.s.canWrite()) return
    const after = readRow(doc, rowId) ?? {}
    const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
    const people = readPeople(this.s.workspace)
    for (const prop of readProps(doc).filter((p) => p.type === 'person')) {
      const old = new Set(ids(before?.[prop.id]))
      const added = ids(after[prop.id]).filter((id) => !old.has(id))
      if (!added.length) continue
      recordAssignment(this.s.workspace, {
        docId: rowId, dbId: db.id, page: rowLinkPath(db.title, String(after[TITLE_PROP] ?? '')), prop: prop.name, author, to: accountsOf(added, people),
      })
    }
  }

  /** read_page 的標頭：有沒解決的留言時提一下。 */
  private async commentNote(docId: string): Promise<string> {
    const open = (await this.s.withDoc(docId, readThreads)).filter((x) => !x.resolved).length
    return open ? ` · ${open} 個未解決的留言（用 list_comments 看）` : ''
  }

  /** 有正文的頁面（筆記、資料列）的文件 ID。 */
  private async commentable(ref: string): Promise<{ t: Target; docId: string }> {
    const t = await this.resolve(ref)
    if (t.kind === 'node' && t.node.kind !== 'note') throw new ToolError(`${this.label(t)}是${KIND_LABEL[t.node.kind]}，只有筆記和資料列的正文可以留言。`)
    return { t, docId: t.kind === 'row' ? t.rowId : t.node.id }
  }

  async listComments(ref: string, includeResolved = false): Promise<string> {
    const { t, docId } = await this.commentable(ref)
    const threads = await this.s.withDoc(docId, readThreads)
    const shown = threads.filter((x) => includeResolved || !x.resolved)
    if (!shown.length) return `${this.label(t)}沒有${includeResolved ? '' : '未解決的'}留言。`
    return shown
      .map((x) => {
        const head = `## 討論串 ${x.id}${x.resolved ? `（已解決，${x.resolved.by.name}）` : ''}`
        const quote = x.range ? `> ${x.quote.replace(/\n/g, '\n> ')}` : `> （原文已刪除）${x.quote}`
        const msgs = x.messages.map((m) => `- ${m.author.name}（${new Date(m.at).toISOString()}）：${m.text}`)
        return [head, quote, ...msgs].join('\n')
      })
      .join('\n\n')
  }

  /** 新的討論串（`quote` 是正文裡剛好出現一次的一段文字）或回覆（`thread`）。 */
  async addComment(input: { page: string; text: string; quote?: string; thread?: string }): Promise<string> {
    const { t, docId } = await this.commentable(input.page)
    this.writable(docId)
    const author = await this.author()
    const { doc } = await this.s.editing(docId)
    if (input.thread) {
      const participants = participantsOf(readThreads(doc).find((x) => x.id === input.thread)?.messages ?? [])
      const messageId = addReply(doc, input.thread, { author, text: input.text })
      if (!messageId) throw new ToolError(`${this.label(t)}沒有討論串 ${input.thread}。先用 list_comments 找到 ID。`)
      await this.notify(t, docId, 'reply', input.thread, messageId, input.text, participants, author)
      await this.s.flush()
      return `已回覆${this.label(t)}的討論串 ${input.thread}。`
    }
    const quote = input.quote ?? ''
    if (!quote) throw new ToolError('新的討論串要給 quote（正文裡要留言的那段文字）；回覆要給 thread。')
    const body = doc.getText('body').toString()
    const from = body.indexOf(quote)
    if (from < 0) throw new ToolError(`在${this.label(t)}找不到 quote：「${quote}」。先用 read_page 確認正文。`)
    const count = body.split(quote).length - 1
    if (count > 1) throw new ToolError(`quote「${quote}」在${this.label(t)}出現了 ${count} 次，請給更長、只出現一次的一段文字。`)
    const id = addThread(doc, { from, to: from + quote.length, author, text: input.text })
    const messageId = readThreads(doc).find((x) => x.id === id)?.messages[0]?.id
    if (messageId) await this.notify(t, docId, 'comment', id, messageId, input.text, [], author)
    await this.s.flush()
    return `已在${this.label(t)}留言（討論串 ${id}）。`
  }

  async resolveComment(input: { page: string; thread: string; resolved: boolean }): Promise<string> {
    const { t, docId } = await this.commentable(input.page)
    this.writable(docId)
    const { doc } = await this.s.editing(docId)
    if (!setResolved(doc, input.thread, input.resolved ? await this.author() : null)) {
      throw new ToolError(`${this.label(t)}沒有討論串 ${input.thread}。先用 list_comments 找到 ID。`)
    }
    await this.s.flush()
    return `已把${this.label(t)}的討論串 ${input.thread}${input.resolved ? '標成已解決' : '重新打開'}。`
  }

  // ── 資料庫 ──

  async createDatabase(input: {
    title: string
    parent?: string
    properties?: PropInput[]
  }): Promise<string> {
    this.writable()
    const parent = input.parent ? (await this.resolveKind(input.parent, 'folder')).id : ''
    // 先檢查欄位，避免建到一半
    const defs = await this.propDefs(input.properties ?? [], [zhTW.database.titleProp])
    const id = createNode(this.s.workspace, { kind: 'database', title: input.title.trim(), parent })
    await this.s.withDoc(id, (doc) => {
      initDatabase(doc, { title: zhTW.database.titleProp, view: zhTW.database.defaultView })
      this.addProps(doc, defs)
    })
    await this.s.flush()
    return `已建立資料庫「${input.title.trim()}」（id: ${id}）。\n\n${await this.readDatabase(id)}`
  }

  /** 在已經有的資料庫新增欄位。 */
  async addProperty(input: { database: string; properties: PropInput[] }): Promise<string> {
    const db = await this.resolveKind(input.database, 'database')
    this.writable(db.id)
    if (!input.properties.length) throw new ToolError('properties 至少要有一個欄位。')
    await this.s.withDoc(db.id, async (doc) => {
      const defs = await this.propDefs(input.properties, readProps(doc).map((p) => p.name))
      doc.transact(() => this.addProps(doc, defs))
    })
    await this.s.flush()
    return `已在資料庫「${db.title}」新增欄位：${input.properties.map((p) => `${p.name.trim()}（${p.type}）`).join('、')}。\n\n${await this.readDatabase(db.id)}`
  }

  /** 檢查要新增的欄位（名稱不能重複、關聯要有目標、公式要有內容），關聯的目標換成資料庫 ID。 */
  private async propDefs(inputs: PropInput[], existing: string[]): Promise<(PropInput & { target?: string })[]> {
    const key = (s: string) => s.trim().toLocaleLowerCase()
    const taken = new Set(existing.map(key))
    const out: PropInput[] = []
    for (const p of inputs) {
      const name = p.name.trim()
      if (!name) throw new ToolError('欄位名稱不能是空的。')
      // 欄位值是用名稱指定的（add_row、update_row），同名的欄位會分不出來
      if (taken.has(key(name))) throw new ToolError(`已經有「${name}」這個欄位，請換一個名稱。`)
      taken.add(key(name))
      let target: string | undefined
      if (p.type === 'relation') {
        if (!p.target) throw new ToolError(`關聯欄位「${name}」要指定 target（連到哪個資料庫）。`)
        target = (await this.resolveKind(p.target, 'database')).id
      }
      if (p.type === 'formula' && !p.formula) throw new ToolError(`公式欄位「${name}」要給 formula。`)
      out.push({ ...p, name, target })
    }
    return out
  }

  private addProps(doc: Y.Doc, defs: PropInput[]) {
    for (const p of defs) {
      const propId = addProp(doc, { name: p.name, type: p.type, target: p.target, formula: p.type === 'formula' ? p.formula : undefined })
      if (p.type === 'select' || p.type === 'multi_select') for (const o of p.options ?? []) addOption(doc, propId, o)
    }
  }

  async readDatabase(ref: string, opts: { view?: string; limit?: number } = {}): Promise<string> {
    const node = await this.resolveKind(ref, 'database')
    await this.s.flush()
    return this.s.withDoc(node.id, async (doc) => {
      const props = readProps(doc)
      const views = readViews(doc)
      const view = opts.view ? views.find((v) => v.name === opts.view || v.id === opts.view) : views[0]
      if (opts.view && !view) throw new ToolError(`資料庫「${node.title}」沒有「${opts.view}」這個檢視。有：${views.map((v) => v.name).join('、')}`)
      const result = await this.s.host.queryView(node.id, view?.id ?? DEFAULT_VIEW)
      const people = readPeople(this.s.workspace)
      const limit = opts.limit ?? 100
      const rows = result.rows.slice(0, limit)
      const cols = props.filter((p) => !view?.hidden.includes(p.id) || p.id === TITLE_PROP)
      const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ')
      const table = [
        `| ${cols.map((p) => cell(p.name)).join(' | ')} | id |`,
        `| ${cols.map(() => '---').join(' | ')} | --- |`,
        ...rows.map((rowId) => {
          const values = readRow(doc, rowId) ?? {}
          return `| ${cols.map((p) => cell(display(p, values[p.id], result.computed[rowId]?.[p.id]?.display, people))).join(' | ')} | ${rowId} |`
        }),
      ]
      const schema = props.map((p) => `- ${p.name}：${p.type}${p.options.length ? `（選項：${p.options.map((o) => o.name).join('、')}）` : ''}`)
      return [
        `# ${node.title}`,
        `資料庫 · id: ${node.id} · 檢視「${view?.name ?? DEFAULT_VIEW}」 · 顯示 ${rows.length} / 符合 ${result.rows.length} / 共 ${result.total} 列`,
        '',
        '欄位：',
        ...schema,
        '',
        ...(rows.length ? table : ['（沒有資料列）']),
      ].join('\n')
    })
  }

  private async rowProps(db: TreeNode, rowId: string): Promise<string> {
    await this.s.flush()
    const result = await this.s.host.queryView(db.id, DEFAULT_VIEW)
    const people = readPeople(this.s.workspace)
    return this.s.withDoc(db.id, (doc) => {
      const values = readRow(doc, rowId) ?? {}
      return readProps(doc)
        .filter((p) => p.id !== TITLE_PROP)
        .map((p) => `- ${p.name}：${display(p, values[p.id], result.computed[rowId]?.[p.id]?.display, people) || '—'}`)
        .join('\n')
    })
  }

  async addRow(input: { database: string; values?: Record<string, unknown>; content?: string }): Promise<string> {
    const db = await this.resolveKind(input.database, 'database')
    this.writable(db.id)
    const rowId = await this.s.withDoc(db.id, async (doc) => {
      const values = await this.cellValues(doc, db, input.values ?? {})
      const id = addRow(doc, values)
      await this.notifyAssigned(db, doc, id, null)
      return id
    })
    if (input.content) {
      const { doc, awareness } = await this.s.editing(rowId)
      await typeText(doc.getText('body'), 0, input.content, awareness, this.typing)
    }
    await this.s.flush()
    return `已在資料庫「${db.title}」新增一列（id: ${rowId}）。\n${await this.rowProps(db, rowId)}`
  }

  async updateRow(input: { row: string; database?: string; values: Record<string, unknown> }): Promise<string> {
    const t = await this.resolve(input.database ? `${input.database}/${input.row}` : input.row).catch(async (e) => {
      // 給了資料庫時，row 也可能是 ID
      if (!input.database) throw e
      const db = await this.resolveKind(input.database, 'database')
      const hit = await this.s.withDoc(db.id, (d) => (rowsMap(d).has(input.row) ? input.row : findRowByTitle(rowsOf(d), input.row)?.id))
      if (!hit) throw e
      return { kind: 'row' as const, db, rowId: hit, title: '' }
    })
    if (t.kind !== 'row') throw new ToolError(`「${input.row}」不是資料列。用「資料庫/列」或列的 ID。`)
    this.writable(t.db.id)
    await this.s.withDoc(t.db.id, async (doc) => {
      const before = readRow(doc, t.rowId)
      const values = await this.cellValues(doc, t.db, input.values, before ?? {})
      doc.transact(() => {
        for (const [propId, v] of Object.entries(values)) setCell(doc, t.rowId, propId, v)
      })
      await this.notifyAssigned(t.db, doc, t.rowId, before)
    })
    await this.s.flush()
    return `已更新資料列（id: ${t.rowId}）。\n${await this.rowProps(t.db, t.rowId)}`
  }

  /** 欄位名稱 → 值（模型給的是名稱和人看得懂的值）轉成 propId → 儲存的值。單選、多選、人員沒有的選項會自動新增。 */
  private async cellValues(doc: Y.Doc, db: TreeNode, input: Record<string, unknown>, current: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const props = readProps(doc)
    const out: Record<string, unknown> = {}
    for (const [key, raw] of Object.entries(input)) {
      const prop = props.find((p) => p.id === key) ?? props.find((p) => p.name.trim().toLocaleLowerCase() === key.trim().toLocaleLowerCase())
      if (!prop) throw new ToolError(`資料庫「${db.title}」沒有「${key}」這個欄位。有：${props.map((p) => p.name).join('、')}`)
      out[prop.id] = await this.toStored(doc, prop, raw, current[prop.id])
    }
    return out
  }

  private async toStored(doc: Y.Doc, prop: PropDef, raw: unknown, current?: unknown): Promise<unknown> {
    if (raw === null || raw === undefined || raw === '') return null
    const list = (v: unknown) => (Array.isArray(v) ? v : String(v).split(/[,，、]/)).map((x) => String(x).trim()).filter(Boolean)
    const bad = (why: string): never => {
      throw new ToolError(`欄位「${prop.name}」（${prop.type}）${why}`)
    }
    const type: PropType = prop.type
    switch (type) {
      case 'title':
      case 'text':
      case 'url':
        return String(raw)
      case 'number': {
        const n = typeof raw === 'number' ? raw : Number(String(raw).replace(/,/g, ''))
        return Number.isFinite(n) ? n : bad(`要是數字，收到「${String(raw)}」。`)
      }
      case 'checkbox':
        if (typeof raw === 'boolean') return raw
        if (/^(true|yes|1|是|✓)$/i.test(String(raw).trim())) return true
        if (/^(false|no|0|否)$/i.test(String(raw).trim())) return false
        return bad('要是 true 或 false。')
      case 'date': {
        const s = String(raw).trim().replace(' ', 'T')
        return DATE.test(s) ? s : bad(`要是 YYYY-MM-DD 或 YYYY-MM-DDTHH:MM，收到「${String(raw)}」。`)
      }
      case 'select':
      case 'multi_select': {
        const names = type === 'select' ? [String(raw).trim()] : list(raw)
        const ids = names.map((name) => prop.options.find((o) => o.name.trim().toLocaleLowerCase() === name.toLocaleLowerCase())?.id ?? addOption(doc, prop.id, name))
        return type === 'select' ? ids[0] : ids
      }
      case 'person': {
        // 人員清單裡的名字 → 工作區成員（名稱或 email，會新增並連到帳號）→ 新增人員
        const people = readPeople(this.s.workspace)
        const names = list(raw)
        const same = (a: string, b: string) => a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase()
        const members = names.some((n) => !people.some((p) => same(p.name, n))) ? await this.members() : []
        return names.map((name) => {
          const person = people.find((p) => same(p.name, name))
          if (person) return person.id
          const m = members.find((x) => same(x.name, name) || (x.email && same(x.email, name)))
          return m ? personForMember(this.s.workspace, m) : addPerson(this.s.workspace, name)
        })
      }
      case 'relation': {
        if (!prop.target) return bad('沒有設定連到哪個資料庫。')
        const rows = await this.s.withDoc(prop.target, rowsOf)
        return list(raw).map((x) => rows.find((r) => r.id === x)?.id ?? findRowByTitle(rows, x)?.id ?? bad(`連到的資料庫裡沒有「${x}」這一列。`))
      }
      case 'rollup':
      case 'formula':
        return bad('是計算出來的，不能直接設定。')
      case 'image': {
        // 這一格已經有的圖片（檔名或 blob ID）留著；其他的當成路徑或網址讀進來
        // 不能用 list()：網址和 data: URL 裡會有逗號
        const had = fileEntries(current)
        const out: ReturnType<typeof fileEntries> = []
        for (const src of (Array.isArray(raw) ? raw : [raw]).map((x) => String(x).trim()).filter(Boolean)) {
          const kept = had.find((f) => f.id === src || f.name === src)
          if (kept) {
            if (!out.some((f) => f.id === kept.id)) out.push(kept)
            continue
          }
          const img = await loadImage(src).catch((e) => (e instanceof ImageError ? bad(`：${e.message}`) : Promise.reject(e)))
          const ref = await this.s.host.putBlob(img.data, img.mime)
          if (!out.some((f) => f.id === ref.id)) out.push({ id: ref.id, name: img.name, mime: img.mime, size: img.data.length })
        }
        return out
      }
      case 'file': {
        // 只能拿掉：留下的用檔名（或 blob ID）指定。上傳任意檔案要在 App 裡做
        const had = fileEntries(current)
        return list(raw).map((x) => had.find((f) => f.id === x || f.name === x) ?? bad(`只能留下這一格已經有的檔案（${had.map((f) => f.name).join('、') || '目前沒有'}）；新的檔案要在 App 裡上傳。圖片可以改用 image 欄位。`))
      }
      default: {
        // 新增了欄位類型卻沒在這裡處理：typecheck 會在這裡失敗
        const unknown: never = type
        return bad(`是 MCP 還不支援的類型（${String(unknown)}）。`)
      }
    }
  }
}

/**
 * HTML 頁面在沙盒裡看不到的東西：預設不能連網、沒有 localStorage 之類的儲存空間。
 * 不擋下來（使用者可以在 App 裡打開連網），只提醒模型。
 */
export function htmlWarnings(html: string): string[] {
  const out: string[] = []
  if (/<(script|link|img|iframe|video|audio|source)\b[^>]*\b(src|href)\s*=\s*["']?(https?:)?\/\//i.test(html) || /@import\s+(url\()?["']?(https?:)?\/\//i.test(html))
    out.push('注意：這個頁面引用了網路上的資源。App 預設不讓 HTML 頁面連網（使用者要在那台裝置上打開「允許連網」），最好把 CSS、JS 寫在頁面裡。')
  if (/\b(localStorage|sessionStorage|indexedDB|document\.cookie)\b/.test(html))
    out.push('注意：沙盒裡不能用 localStorage、sessionStorage、IndexedDB 和 cookie（會丟出例外），狀態請放在記憶體裡。')
  return out
}

/** 儲存的值 → 給模型看的文字。計算型欄位用查詢結果的 display。 */
function display(prop: PropDef, value: unknown, computed: string | undefined, people: { id: string; name: string }[]): string {
  if (computed !== undefined && (prop.type === 'relation' || prop.type === 'rollup' || prop.type === 'formula')) return computed
  if (value === null || value === undefined) return ''
  const ids = Array.isArray(value) ? value.map(String) : [String(value)]
  switch (prop.type) {
    case 'select':
    case 'multi_select':
      return ids.map((id) => prop.options.find((o) => o.id === id)?.name ?? id).join(', ')
    case 'person':
      return ids.map((id) => people.find((p) => p.id === id)?.name ?? id).join(', ')
    case 'checkbox':
      return value === true ? '✓' : ''
    case 'file':
    case 'image':
      return Array.isArray(value) ? value.map((f) => String((f as { name?: string }).name ?? '')).join(', ') : ''
    default:
      return typeof value === 'object' ? JSON.stringify(value) : String(value)
  }
}
