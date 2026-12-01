import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { expect, test } from '@playwright/test'
import { removeRelayData, startRelay, type RunningRelay } from '../../../packages/sync-client/testing/relay'
import { cleanup, launch, type Launched } from './fixtures'
import { editor, newAccount, startSync, treeItem, type Account } from './helpers'

// MCP server（打包好的 apps/mcp/dist/main.js，用 stdio 啟動，跟 Claude Code 接上的方式一樣）
// 透過 Relay 加入 App 的工作區：呼叫工具寫入的內容即時出現在 App 裡，App 也看得到 Claude 的頭像和游標。

let relay: RunningRelay
let s: Launched
let client: Client | null = null
let data: string
test.beforeEach(async () => {
  relay = await startRelay()
  s = await launch()
  data = mkdtempSync(join(tmpdir(), 'sd-mcp-e2e-'))
})
test.afterEach(async () => {
  await client?.close()
  client = null
  await s.app.close()
  cleanup(s.userData)
  await relay.stop()
  removeRelayData(relay.data)
  rmSync(data, { recursive: true, force: true })
})

/** 用帳號建立一個個人存取 token（就像使用者在設定頁建立的那樣）。 */
async function createToken(account: Account): Promise<string> {
  const base = relay.url.replace(/^ws/, 'http').replace(/\/sync$/, '')
  const login = (await (await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(account) })).json()) as { token: string }
  const res = await fetch(`${base}/api/tokens`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` }, body: '{"label":"MCP"}' })
  return ((await res.json()) as { token: string }).token
}

async function connectMcp(room: string, token: string, typingMs: number) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(__dirname, '..', '..', 'mcp', 'dist', 'main.js'), '--relay', relay.url, '--room', room, '--data', data, '--typing-ms', String(typingMs)],
    // token 只能用環境變數給
    env: { ...(process.env as Record<string, string>), SHARE_DOC_TOKEN: token },
    stderr: 'inherit',
  })
  client = new Client({ name: 'e2e', version: '0' })
  await client.connect(transport)
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client!.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
    expect(r.isError, r.content[0]?.text).toBeFalsy()
    return r.content.map((c) => c.text).join('\n')
  }
}

test('MCP：建立筆記、打字進正在看的那篇、新增資料列，App 即時看到，也看得到 Claude', async () => {
  test.setTimeout(60_000)
  const { page } = s
  const me = newAccount('使用者')
  const room = await startSync(page, relay.url, me)
  const call = await connectMcp(room, await createToken(me), 20)

  // 建立筆記：檔案樹出現，打開後看得到內容
  await call('create_page', { title: 'Claude 的筆記', content: '# 來自 MCP\n\n第一段' })
  await expect(treeItem(page, 'Claude 的筆記')).toBeVisible()
  await treeItem(page, 'Claude 的筆記').click()
  await expect(editor(page)).toContainText('第一段')

  // 使用者正看著這篇時，Claude 接著寫：一段一段出現，頭像和游標都在
  const typing = call('edit_page', { page: 'Claude 的筆記', action: 'append', text: '這一段是 Claude 透過 MCP 一個字一個字打進來的，App 裡看得到游標跟著移動。' })
  const avatar = page.getByTestId('presence-avatars').locator('[title="Claude"]')
  await expect(avatar).toBeVisible()
  await expect(page.locator('.cm-ySelectionCaret')).toBeVisible()
  // 還在打的時候只出現了一部分
  await expect(editor(page)).toContainText('這一段是')
  await typing
  await expect(editor(page)).toContainText('App 裡看得到游標跟著移動。')

  // 資料庫：建立、新增列，App 的表格看得到
  await call('create_database', { title: '待辦', properties: [{ name: '狀態', type: 'select', options: ['待辦', '完成'] }] })
  await call('add_row', { database: '待辦', values: { 名稱: '試用 MCP', 狀態: '完成' } })
  await treeItem(page, '待辦').click()
  await expect(page.getByTestId('database-page')).toBeVisible()
  await expect(page.getByTestId('database-page').getByTestId('title-input')).toHaveValue('試用 MCP')
  await expect(page.getByTestId('database-page')).toContainText('完成')

  // App 裡改的，MCP 讀得到
  await treeItem(page, 'Claude 的筆記').click()
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('\n\n使用者補充')
  await expect.poll(async () => call('read_page', { page: 'Claude 的筆記' })).toContain('使用者補充')
})
