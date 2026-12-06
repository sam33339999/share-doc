// 透過真的 sd-relay 測試：一邊是 MCP server（用 MCP client 呼叫工具），一邊是「App」（另一個共編者，各自的本地副本）。
// 檢查 App 那邊收得到修改、看得到 Claude 的頭像和游標。
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { addLabel, addPerson, addReply, createNode, fileEntries, linkPerson, notificationsFor, readLabels, readNodeLabels, readPeople, readProps, readRow, readThreads, readTree, rowsOf, updateLabel, writeSite } from '@share-doc/model'
import { afterAll, afterEach, beforeEach, describe, expect, inject, it, vi } from 'vitest'
import { signUp, type TestAccount } from '../../../packages/sync-client/testing/relay'
import * as Y from 'yjs'
import { createServer } from '../src/server'
import { DEFAULT_OPTIONS, Session, type SessionOptions } from '../src/session'

const dirs: string[] = []
const sessions: Session[] = []
/** 每個測試一個新帳號（「App」和 MCP 用同一個帳號 = 同一個人的兩個連線）。 */
let account: TestAccount
beforeEach(async () => {
  account = await signUp(inject('relayUrl'))
})
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()))
})
afterAll(() =>
  dirs.forEach((d) => {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      /* Windows 上還開著的 SQLite 刪不掉，沒關係 */
    }
  }),
)

async function open(room: string, over: Partial<SessionOptions> = {}) {
  const data = mkdtempSync(join(tmpdir(), 'sd-mcp-'))
  dirs.push(data)
  const s = await Session.open({ ...DEFAULT_OPTIONS, relay: inject('relayUrl'), room, token: account.token, data, typingMs: 0, lingerMs: 3000, ...over })
  sessions.push(s)
  return s
}

/** MCP server + client，回傳呼叫工具的函式。 */
async function mcp(session: Session) {
  const [ct, st] = InMemoryTransport.createLinkedPair()
  await createServer(session, 'test').connect(st)
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(ct)
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
    return { text: r.content.map((c) => c.text).join('\n'), isError: !!r.isError }
  }
}

/** 「App」：另一個共編者。 */
async function app(room: string) {
  return open(room, { user: { name: '使用者', color: '#3366ff', colorLight: '#3366ff33' } })
}

const titleOf = (s: Session, title: string) => [...readTree(s.workspace).values()].find((n) => n.title === title)
/** 等到 App 那邊的檔案樹出現這個標題。 */
const waitTitle = (s: Session, title: string) =>
  vi.waitFor(() => {
    const n = titleOf(s, title)
    if (!n) throw new Error(`還沒有「${title}」`)
    return n
  })

describe('MCP server（經過 Relay）', () => {
  it('列出工具', async () => {
    const s = await open(randomUUID())
    const [ct, st] = InMemoryTransport.createLinkedPair()
    await createServer(s, 'test').connect(st)
    const client = new Client({ name: 'test', version: '0' })
    await client.connect(ct)
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        'add_comment', 'add_property', 'add_row', 'backlinks', 'create_database', 'create_html_page', 'create_page', 'edit_page', 'list_comments', 'list_pages',
        'list_labels', 'read_database', 'read_page', 'read_page_file', 'resolve_comment', 'search', 'set_labels', 'update_row',
      ].sort(),
    )
  })

  it('權限：token 不對就連不上；viewer 的 token 讀得到、寫入的工具回報只能檢視', async () => {
    const room = randomUUID()
    const viewer = await app(room)
    createNode(viewer.workspace, { kind: 'note', title: '公告' })
    await viewer.flush()

    const bad = await open(room, { token: 'sd_wrong', syncTimeoutMs: 3000 })
    expect(bad.status).toMatchObject({ state: 'error', code: 'auth' })

    // 用 owner 的帳號發 viewer 邀請，另一個帳號接受後用它的 token
    const base = inject('relayUrl').replace(/^ws/, 'http').replace(/\/sync$/, '')
    const invite = (await (await fetch(`${base}/api/rooms/${room}/invites`, { method: 'POST', headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json' }, body: '{"role":"viewer"}' })).json()) as { code: string }
    const reader = await signUp(inject('relayUrl'), '讀者')
    await fetch(`${base}/api/invites/${invite.code}/accept`, { method: 'POST', headers: { Authorization: `Bearer ${reader.token}` } })
    const s = await open(room, { token: reader.token })
    expect(s.status).toMatchObject({ state: 'online', role: 'viewer' })
    const call = await mcp(s)
    expect((await call('list_pages')).text).toContain('公告')
    const r = await call('create_page', { title: '不行' })
    expect(r).toMatchObject({ isError: true })
    expect(r.text).toContain('只能檢視')
  })

  it('訪客：只看得到分享給他的頁面；viewer 不能改、不能新增頁面；editor 可以改那一頁', async () => {
    const room = randomUUID()
    const owner = await app(room)
    const shared = createNode(owner.workspace, { kind: 'note', title: '分享的頁面' })
    createNode(owner.workspace, { kind: 'note', title: '秘密' })
    await owner.withDoc(shared, (d) => d.getText('body').insert(0, '給訪客看的'))
    await owner.flush()

    const base = inject('relayUrl').replace(/^ws/, 'http').replace(/\/sync$/, '')
    const guest = await signUp(inject('relayUrl'), '訪客')
    const share = (role: string) =>
      fetch(`${base}/api/rooms/${room}/docs/${shared}/share`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: guest.email, role }),
      })
    expect((await share('viewer')).ok).toBe(true)

    const s = await open(room, { token: guest.token })
    expect(s.status).toMatchObject({ state: 'online', guest: true })
    const call = await mcp(s)
    const pages = (await call('list_pages')).text
    expect(pages).toContain('分享的頁面')
    expect(pages).not.toContain('秘密')
    expect((await call('read_page', { page: '分享的頁面' })).text).toContain('給訪客看的')
    expect((await call('read_page', { page: '秘密' })).text).toContain('找不到')
    expect((await call('edit_page', { page: '分享的頁面', action: 'append', text: '不行' })).text).toContain('只能檢視')
    expect((await call('create_page', { title: '新的' })).text).toContain('訪客')

    // 改成可編輯：MCP 收到新的權限後就能改
    await share('editor')
    await vi.waitFor(() => expect(s.status.docs?.[shared]).toBe('editor'))
    expect((await call('edit_page', { page: '分享的頁面', action: 'append', text: '訪客補充' })).isError).toBe(false)
    const doc = await owner.registry.acquire(shared)
    await vi.waitFor(() => expect(doc.getText('body').toString()).toBe('給訪客看的\n\n訪客補充'))
    owner.registry.release(shared)
  })

  it('建立筆記：App 收到檔案樹和正文，看得到 Claude 的頭像和游標', async () => {
    const room = randomUUID()
    const viewer = await app(room)
    const call = await mcp(await open(room))

    const r = await call('create_page', { title: '週會', content: '# 週會\n\n- 討論 MCP' })
    expect(r.isError).toBe(false)
    await vi.waitFor(() => expect(titleOf(viewer, '週會')).toBeTruthy())
    const id = titleOf(viewer, '週會')!.id
    const doc = await viewer.registry.acquire(id)
    await vi.waitFor(() => expect(doc.getText('body').toString()).toBe('# 週會\n\n- 討論 MCP'))

    // 打開那一篇的「App」看得到 Claude，游標在剛打完的位置
    const awareness = viewer.presence.acquire(id, doc)
    await vi.waitFor(() => {
      const claude = [...awareness.getStates().values()].find((st) => st.user?.name === 'Claude')
      expect(claude?.user?.color).toBe(DEFAULT_OPTIONS.user.color)
      // 跟 y-codemirror.next 一樣直接拿收到的 JSON 解析（不先正規化），App 才畫得出游標
      const head = Y.createAbsolutePositionFromRelativePosition(claude!.cursor.head, doc)
      expect(head?.type).toBe(doc.getText('body'))
      expect(head?.index).toBe(doc.getText('body').length)
    })
    viewer.presence.release(id, doc)
    viewer.registry.release(id)
  })

  it('標籤：列出、貼上（沒有的自動新增）、拿掉；read_page 顯示標籤；App 收到；只有筆記可以貼', async () => {
    const room = randomUUID()
    const viewer = await app(room)
    const id = createNode(viewer.workspace, { kind: 'note', title: '週會' })
    const work = addLabel(viewer.workspace, { name: '工作' })
    updateLabel(viewer.workspace, work, { description: '公司的會議和專案' })
    createNode(viewer.workspace, { kind: 'folder', title: '資料夾' })
    const call = await mcp(await open(room))
    await vi.waitFor(async () => expect((await call('list_labels')).text).toContain('工作（0 篇）：公司的會議和專案'))

    const r = await call('set_labels', { page: '週會', add: ['工作', '重要'] })
    expect(r.isError).toBe(false)
    expect(r.text).toContain('標籤：工作、重要')
    await vi.waitFor(() => {
      const labels = readLabels(viewer.workspace)
      expect(labels.map((l) => l.name)).toEqual(['工作', '重要'])
      expect([...readNodeLabels(viewer.workspace, id).labels.keys()].sort()).toEqual(labels.map((l) => l.id).sort())
    })
    expect((await call('read_page', { page: '週會' })).text).toContain('標籤：工作、重要')

    const r2 = await call('set_labels', { page: '週會', remove: ['重要', '不存在'] })
    expect(r2.text).toContain('標籤：工作')
    expect(r2.text).toContain('找不到這些標籤（沒有拿掉）：不存在')
    await vi.waitFor(() => expect(readNodeLabels(viewer.workspace, id).dismissed.size).toBe(1))

    expect((await call('set_labels', { page: '資料夾', add: ['工作'] })).isError).toBe(true)
  })

  it('打字效果：一段一段送出；打字期間使用者在前面加字，後面的字還是接在對的地方', async () => {
    const room = randomUUID()
    const viewer = await app(room)
    const id = createNode(viewer.workspace, { kind: 'note', title: '草稿' })
    const doc = await viewer.registry.acquire(id)
    doc.getText('body').insert(0, '開頭')
    await viewer.flush()
    const call = await mcp(await open(room, { typingMs: 15 }))

    let updates = 0
    doc.on('update', () => updates++)
    const typing = call('edit_page', { page: '草稿', action: 'append', text: '這是一段比較長的文字，會一段一段出現在 App 裡。' })
    // 打字期間，使用者在最前面加字
    await vi.waitFor(() => expect(doc.getText('body').length).toBeGreaterThan(4))
    doc.getText('body').insert(0, '【使用者】')
    expect((await typing).isError).toBe(false)
    await vi.waitFor(() => expect(doc.getText('body').toString()).toBe('【使用者】開頭\n\n這是一段比較長的文字，會一段一段出現在 App 裡。'))
    expect(updates).toBeGreaterThan(5)
    viewer.registry.release(id)
  })

  it('修改正文：插入、取代、anchor 找不到或不唯一時回報錯誤', async () => {
    const room = randomUUID()
    const viewer = await app(room)
    const call = await mcp(await open(room))
    await call('create_page', { title: '計畫', content: '目標：A\n\n步驟：B\n\n備註：B' })

    expect((await call('edit_page', { page: '計畫', action: 'insert_after', anchor: '目標：A', text: '、C' })).isError).toBe(false)
    expect((await call('edit_page', { page: '計畫', action: 'replace', anchor: '步驟：B', text: '步驟：先做 B' })).isError).toBe(false)
    expect((await call('edit_page', { page: '計畫', action: 'prepend', text: '# 計畫' })).isError).toBe(false)

    const missing = await call('edit_page', { page: '計畫', action: 'replace', anchor: '不存在', text: 'x' })
    expect(missing).toMatchObject({ isError: true })
    expect(missing.text).toContain('找不到 anchor')
    const twice = await call('edit_page', { page: '計畫', action: 'insert_after', anchor: 'B', text: 'x' })
    expect(twice.isError).toBe(true)
    expect(twice.text).toContain('出現了 2 次')
    expect((await call('read_page', { page: '不存在的頁面' })).text).toContain('找不到「不存在的頁面」')

    const id = (await waitTitle(viewer, '計畫')).id
    const doc = await viewer.registry.acquire(id)
    await vi.waitFor(() => expect(doc.getText('body').toString()).toBe('# 計畫\n\n目標：A、C\n\n步驟：先做 B\n\n備註：B'))
    expect((await call('read_page', { page: id })).text).toContain('步驟：先做 B')
    viewer.registry.release(id)
  })

  it('留言：MCP 留言、App 回覆、MCP 讀到並標成已解決；quote 找不到或不唯一時回報錯誤', async () => {
    const room = randomUUID()
    const viewer = await app(room)
    const call = await mcp(await open(room))
    await call('create_page', { title: '提案', content: '預算三百萬。\n\n時程三個月，三個月後驗收。' })

    const r = await call('add_comment', { page: '提案', quote: '預算三百萬', text: '預算的來源？' })
    expect(r.isError).toBe(false)
    const thread = /討論串 ([0-9a-f-]+)/.exec(r.text)![1]!
    expect((await call('add_comment', { page: '提案', quote: '不存在', text: 'x' })).text).toContain('找不到 quote')
    expect((await call('add_comment', { page: '提案', quote: '三個月', text: 'x' })).text).toContain('出現了 2 次')
    expect((await call('add_comment', { page: '提案', text: 'x' })).isError).toBe(true)
    expect((await call('read_page', { page: '提案' })).text).toContain('1 個未解決的留言')

    // App 收到討論串，回覆
    const id = (await waitTitle(viewer, '提案')).id
    const doc = await viewer.registry.acquire(id)
    await vi.waitFor(() => expect(readThreads(doc)).toHaveLength(1))
    const [t] = readThreads(doc)
    expect(t).toMatchObject({ id: thread, quote: '預算三百萬', range: { from: 0, to: 5 } })
    expect(t!.messages[0]).toMatchObject({ text: '預算的來源？', author: { name: 'Claude' } })
    // 作者帶著 Relay 帳號的 ID（App 用來判斷「自己寫的」、發通知）
    expect(t!.messages[0]!.author.id).toMatch(/\S/)
    // 另一個人（帳號 ID 是 other）回覆：之後 Claude 回覆時要通知他
    addReply(doc, thread, { author: { id: 'other', name: '使用者' }, text: '去年的結餘' })

    // MCP 讀到回覆，回覆後標成已解決
    await vi.waitFor(async () => expect((await call('list_comments', { page: '提案' })).text).toContain('使用者（'))
    expect((await call('add_comment', { page: '提案', thread, text: '了解' })).isError).toBe(false)
    expect((await call('resolve_comment', { page: '提案', thread, resolved: true })).isError).toBe(false)
    expect((await call('list_comments', { page: '提案' })).text).toContain('沒有未解決的留言')
    expect((await call('list_comments', { page: '提案', include_resolved: true })).text).toContain('已解決，Claude')
    await vi.waitFor(() => expect(readThreads(doc)[0]!.resolved?.by.name).toBe('Claude'))
    expect(readThreads(doc)[0]!.messages.map((m) => m.text)).toEqual(['預算的來源？', '去年的結餘', '了解'])
    // 通知：參與過的人（other）收到 Claude 的回覆
    await vi.waitFor(() => expect(notificationsFor(viewer.workspace, 'other').map((n) => [n.reason, n.excerpt, n.page])).toEqual([['reply', '了解', '提案']]))
    viewer.registry.release(id)
  })

  it('HTML 頁面：建立、讀出原始碼、用 edit_page 改；App 收到 html 種類的節點；提醒外部資源和 localStorage', async () => {
    const room = randomUUID()
    const viewer = await app(room)
    const call = await mcp(await open(room))

    const html = '<!doctype html>\n<h1>計數器</h1>\n<button id="b">0</button>\n<script>let n = 0; b.onclick = () => (b.textContent = ++n)</script>'
    const r = await call('create_html_page', { title: '計數器', html })
    expect(r.isError).toBe(false)
    expect(r.text).toContain('已建立 HTML 頁面「計數器」')
    expect(r.text).not.toContain('注意')
    const node = await waitTitle(viewer, '計數器')
    expect(node.kind).toBe('html')
    const doc = await viewer.registry.acquire(node.id)
    await vi.waitFor(() => expect(doc.getText('body').toString()).toBe(html))

    expect((await call('list_pages')).text).toContain('[HTML 頁面] 計數器')
    const read = (await call('read_page', { page: '計數器' })).text
    expect(read).toContain('HTML 頁面 · id:')
    expect(read).toContain('```html\n<!doctype html>')
    expect((await call('edit_page', { page: '計數器', action: 'replace', anchor: '<h1>計數器</h1>', text: '<h1>點擊計數</h1>' })).isError).toBe(false)
    await vi.waitFor(() => expect(doc.getText('body').toString()).toContain('<h1>點擊計數</h1>'))
    expect((await call('search', { query: '點擊計數' })).text).toContain('計數器')

    // 用了 CDN、localStorage：建立成功，但提醒模型
    const warn = await call('create_html_page', { title: '圖表', html: '<script src="https://cdn.example.com/chart.js"></script><script>localStorage.x = 1</script>' })
    expect(warn.isError).toBe(false)
    expect(warn.text).toContain('引用了網路上的資源')
    expect(warn.text).toContain('不能用 localStorage')
    expect((await call('create_html_page', { title: '空的', html: '   ' })).isError).toBe(true)
    viewer.registry.release(node.id)
  })

  it('HTML 頁面附帶的檔案（上傳的 zip）：read_page 列出檔案，read_page_file 讀其中一個', async () => {
    const room = randomUUID()
    const viewer = await app(room)
    const id = createNode(viewer.workspace, { kind: 'html', title: '展示' })
    const enc = new TextEncoder()
    const app_ = await viewer.host.putBlob(enc.encode('export const answer = 42'), 'text/javascript')
    const lib = await viewer.host.putBlob(enc.encode('x'.repeat(1000)), 'text/javascript')
    const png = await viewer.host.putBlob(new Uint8Array([1, 2, 3]), 'image/png')
    await viewer.withDoc(id, (d) => {
      d.getText('body').insert(0, '<script type="module" src="js/app.js"></script>')
      writeSite(d, {
        entry: 'index.html',
        files: {
          'js/app.js': { id: app_.id, mime: 'text/javascript', size: 24 },
          'vendor/three.module.js': { id: lib.id, mime: 'text/javascript', size: 1000 },
          'img/a.png': { id: png.id, mime: 'image/png', size: 3 },
        },
      })
    })
    await viewer.flush()

    const call = await mcp(await open(room))
    const read = (await call('read_page', { page: '展示' })).text
    expect(read).toContain('<script type="module" src="js/app.js"></script>')
    expect(read).toContain('這一頁附帶 3 個檔案')
    expect(read).toContain('- js/app.js（24 B）')
    expect(read).toContain('- vendor/three.module.js（1000 B，函式庫）')
    expect(read).toContain('- img/a.png（3 B，不是文字檔）')
    // blob 走 HTTP，比文件晚一點到
    await vi.waitFor(async () => expect((await call('read_page_file', { page: '展示', path: './js/app.js' })).text).toContain('export const answer = 42'), { timeout: 10_000 })
    expect((await call('read_page_file', { page: '展示', path: 'img/a.png' })).text).toContain('不是文字檔')
    expect((await call('read_page_file', { page: '展示', path: 'nope.js' })).isError).toBe(true)
    expect((await call('read_page_file', { page: '展示', path: 'index.html' })).text).toContain('用 read_page 讀')
  })

  it('晚加入：MCP 啟動時先等第一次同步，看得到 App 已經寫好的內容；搜尋和反向連結', async () => {
    const room = randomUUID()
    const viewer = await app(room)
    const a = createNode(viewer.workspace, { kind: 'note', title: '首頁' })
    const b = createNode(viewer.workspace, { kind: 'note', title: '會議' })
    await viewer.withDoc(a, (d) => d.getText('body').insert(0, '歡迎'))
    await viewer.withDoc(b, (d) => d.getText('body').insert(0, '參考 [[首頁]] 的說明，討論藍莓計畫'))
    await viewer.flush()

    const call = await mcp(await open(room))
    const pages = (await call('list_pages')).text
    expect(pages).toContain('[筆記] 首頁')
    expect(pages).toContain('[筆記] 會議')
    expect((await call('read_page', { page: '會議' })).text).toContain('參考 [[首頁]] 的說明')
    expect((await call('search', { query: '藍莓' })).text).toContain('會議')
    expect((await call('backlinks', { page: '首頁' })).text).toContain('會議')
  })

  it('端對端加密的工作區：沒有 SHARE_DOC_KEY 進不去；有 token 的金鑰（App 上線時自動包給它）就能讀寫', async () => {
    const url = inject('relayUrl')
    const room = randomUUID()
    const user = await app(room)
    const page = createNode(user.workspace, { kind: 'note', title: '加密的筆記' })
    await user.withDoc(page, (d) => d.getText('body').insert(0, '只有成員看得到'))
    await user.flush()
    expect((await user.host.e2eeSetup(url)).ok).toBe(true)
    // 設定金鑰後會重新連線；Windows 的 CI 比較慢，等久一點（預設只等 1 秒）
    await vi.waitFor(() => expect(user.status.state).toBe('online'), { timeout: 15_000 })
    expect((await user.host.e2eeEnable()).ok).toBe(true)
    await vi.waitFor(() => expect(user.status.e2ee).toBe(1), { timeout: 15_000 })

    // 建立 token 時一起產生 MCP 的金鑰
    const created = await user.host.relayCall<{ token: string; info: { id: string } }>(url, 'POST', '/api/tokens', { label: 'MCP' })
    if (!created.ok) throw new Error(created.message)
    const key = await user.host.e2eeTokenKey(url, created.data.info.id)
    if (!key.ok) throw new Error(key.message)

    const locked = await open(room, { token: created.data.token })
    expect(locked.status.code).toBe('e2ee-locked')
    await locked.close()
    sessions.splice(sessions.indexOf(locked), 1)

    // App 重新連上時把工作區金鑰包給 token 的金鑰（平常是定期檢查）
    await user.host.setSyncConfig(null)
    await user.host.setSyncConfig({ url, room })
    await vi.waitFor(() => expect(user.status.e2ee === 1 && user.status.state === 'online').toBe(true), { timeout: 15_000 })
    await vi.waitFor(async () => {
      const r = await user.host.relayCall<{ holders: { label: string; wrapped: boolean }[] }>(url, 'GET', `/api/rooms/${room}/e2ee`)
      expect(r.ok && r.data.holders.some((h) => h.label.startsWith('token:') && h.wrapped)).toBe(true)
    }, { timeout: 15_000 })
    const call = await mcp(await open(room, { token: created.data.token, e2eeKey: key.data }))
    expect((await call('read_page', { page: '加密的筆記' })).text).toContain('只有成員看得到')
    expect((await call('edit_page', { page: '加密的筆記', action: 'append', text: '（Claude 補充）' })).isError).toBe(false)
    await vi.waitFor(() => user.withDoc(page, (d) => expect(d.getText('body').toString()).toContain('（Claude 補充）')), { timeout: 15_000 })
  })

  it('資料庫：建立、新增列（用名稱填單選、多選、人員、關聯、日期）、讀取、修改', async () => {
    const room = randomUUID()
    const viewer = await app(room)
    const session = await open(room)
    const call = await mcp(session)

    expect((await call('create_database', { title: '專案' })).isError).toBe(false)
    expect((await call('add_row', { database: '專案', values: { 名稱: 'share-doc' } })).isError).toBe(false)
    const created = await call('create_database', {
      title: '任務',
      properties: [
        { name: '狀態', type: 'select', options: ['待辦', '進行中', '完成'] },
        { name: '標籤', type: 'multi_select' },
        { name: '負責人', type: 'person' },
        { name: '截止', type: 'date' },
        { name: '工時', type: 'number' },
        { name: '專案', type: 'relation', target: '專案' },
        { name: '雙倍工時', type: 'formula', formula: 'prop("工時") * 2' },
      ],
    })
    expect(created.isError).toBe(false)
    expect(created.text).toContain('狀態：select（選項：待辦、進行中、完成）')

    const added = await call('add_row', {
      database: '任務',
      values: { 名稱: '寫 MCP', 狀態: '進行中', 標籤: ['後端', '同步'], 負責人: ['Sam'], 截止: '2026-12-24', 工時: 3, 專案: ['share-doc'] },
      content: '先做讀寫筆記',
    })
    expect(added.isError).toBe(false)
    expect(added.text).toContain('狀態：進行中')
    expect(added.text).toContain('雙倍工時：6')
    expect(added.text).toContain('專案：share-doc')

    // App 那邊：資料列、選項 ID、人員清單、正文
    const db = (await waitTitle(viewer, '任務')).id
    const dbDoc = await viewer.registry.acquire(db)
    await vi.waitFor(() => expect(rowsOf(dbDoc).map((r) => r.title)).toEqual(['寫 MCP']))
    const rowId = rowsOf(dbDoc)[0]!.id
    await viewer.withDoc(rowId, async (d) => vi.waitFor(() => expect(d.getText('body').toString()).toBe('先做讀寫筆記')))

    expect((await call('update_row', { database: '任務', row: '寫 MCP', values: { 狀態: '完成', 工時: 5 } })).text).toContain('雙倍工時：10')

    // 指派：App 那邊把「小明」連到帳號 other，MCP 加上他 → 他收到通知（本來就在的 Sam 不算）
    const xiaoming = addPerson(viewer.workspace, '小明')
    linkPerson(viewer.workspace, xiaoming, 'other')
    await viewer.registry.flush()
    await vi.waitFor(() => expect(readPeople(session.workspace).find((p) => p.name === '小明')?.account).toBe('other'))
    expect((await call('update_row', { database: '任務', row: '寫 MCP', values: { 負責人: ['Sam', '小明'] } })).isError).toBe(false)
    await vi.waitFor(() => expect(notificationsFor(viewer.workspace, 'other').map((n) => [n.reason, n.page, n.prop, n.dbId])).toEqual([['assign', '任務/寫 MCP', '負責人', db]]))
    // App 那邊也收到新的值（欄位用 propId 存，所以只看值）
    await vi.waitFor(() => expect(Object.values(readRow(dbDoc, rowId) ?? {})).toContain(5))
    const table = (await call('read_database', { database: '任務' })).text
    expect(table).toMatch(/\| 寫 MCP \| 完成 \| 後端, 同步 \| Sam, 小明 \| 2026-12-24 \| 5 \| share-doc \| 10 \| .+ \|/)

    // 值不對：回報給模型
    expect((await call('update_row', { row: '任務/寫 MCP', values: { 截止: '明天' } })).text).toContain('YYYY-MM-DD')
    expect((await call('update_row', { row: '任務/寫 MCP', values: { 不存在: 1 } })).text).toContain('沒有「不存在」這個欄位')
    expect((await call('add_row', { database: '任務', values: { 專案: ['沒有這個'] } })).text).toContain('沒有「沒有這個」這一列')
    viewer.registry.release(db)
  })
  it('在已經有的資料庫加欄位；圖片欄位用路徑填、留下舊的、拿掉；不是圖片的檔案不收', async () => {
    const room = randomUUID()
    const viewer = await app(room)
    const session = await open(room)
    const call = await mcp(session)
    expect((await call('create_database', { title: '商品', properties: [{ name: '價格', type: 'number' }] })).isError).toBe(false)
    expect((await call('add_row', { database: '商品', values: { 名稱: '杯子', 價格: 120 } })).isError).toBe(false)

    const added = await call('add_property', {
      database: '商品',
      properties: [
        { name: '照片', type: 'image' },
        { name: '分類', type: 'select', options: ['餐具', '文具'] },
      ],
    })
    expect(added.isError).toBe(false)
    expect(added.text).toContain('照片：image')
    expect(added.text).toContain('分類：select（選項：餐具、文具）')
    // 名稱重複（不分大小寫、前後空白）、關聯沒給目標：整批都不加
    expect((await call('add_property', { database: '商品', properties: [{ name: '備註', type: 'text' }, { name: ' 照片 ', type: 'text' }] })).text).toContain('已經有「照片」這個欄位')
    expect((await call('add_property', { database: '商品', properties: [{ name: '供應商', type: 'relation' }] })).text).toContain('要指定 target')
    expect((await call('add_property', { database: '沒有這個', properties: [{ name: 'x', type: 'text' }] })).isError).toBe(true)

    const db = (await waitTitle(viewer, '商品')).id
    const dbDoc = await viewer.registry.acquire(db)
    await vi.waitFor(() => expect(readProps(dbDoc).map((p) => [p.name, p.type])).toEqual([['名稱', 'title'], ['價格', 'number'], ['照片', 'image'], ['分類', 'select']]))
    const photo = readProps(dbDoc).find((p) => p.name === '照片')!.id

    // 圖片：本機路徑（看內容判斷類型，不看副檔名）
    const dir = mkdtempSync(join(tmpdir(), 'sd-mcp-img-'))
    dirs.push(dir)
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    writeFileSync(join(dir, 'front.png'), png)
    writeFileSync(join(dir, 'back'), new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9]))
    writeFileSync(join(dir, 'secret.png'), 'not an image at all')
    const set = await call('update_row', { row: '商品/杯子', values: { 照片: [join(dir, 'front.png'), join(dir, 'back')] } })
    expect(set.isError).toBe(false)
    expect(set.text).toContain('照片：front.png, back.jpg')
    const rowId = rowsOf(dbDoc)[0]!.id
    await vi.waitFor(() => expect(fileEntries(readRow(dbDoc, rowId)?.[photo]).map((f) => [f.name, f.mime, f.size])).toEqual([['front.png', 'image/png', 11], ['back.jpg', 'image/jpeg', 6]]))
    // blob 也傳到 App 那邊
    const front = fileEntries(readRow(dbDoc, rowId)?.[photo])[0]!.id
    await vi.waitFor(async () => expect((await viewer.host.getBlob(front))?.data).toEqual(png), { timeout: 10_000 })

    // 留下舊的（用檔名）、加新的（data: URL）；沒列出來的拿掉
    const svg = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>')}`
    expect((await call('update_row', { row: '商品/杯子', values: { 照片: ['front.png', svg] } })).text).toContain('照片：front.png, image.svg')
    expect(fileEntries((await session.withDoc(db, (d) => readRow(d, rowId)))?.[photo]).map((f) => f.id)[0]).toBe(front)

    // 不是圖片、找不到、相對路徑：回報給模型，原本的值不動
    expect((await call('update_row', { row: '商品/杯子', values: { 照片: [join(dir, 'secret.png')] } })).text).toContain('不是圖片')
    expect((await call('update_row', { row: '商品/杯子', values: { 照片: [join(dir, 'nope.png')] } })).text).toContain('找不到檔案')
    expect((await call('update_row', { row: '商品/杯子', values: { 照片: ['pics/a.png'] } })).text).toContain('完整路徑')
    expect((await call('read_database', { database: '商品' })).text).toContain('front.png, image.svg')

    // 新增列時一起給；null 清空
    expect((await call('add_row', { database: '商品', values: { 名稱: '盤子', 照片: [join(dir, 'front.png')], 分類: '餐具' } })).text).toContain('照片：front.png')
    expect((await call('update_row', { row: '商品/杯子', values: { 照片: null } })).text).toContain('照片：—')
    viewer.registry.release(db)
  })
})
