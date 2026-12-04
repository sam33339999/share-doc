import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, treeItem } from './helpers'

// AI 對話的留存、列表、全域／頁面兩個分頁（docs/ai-chat-spec.md）。
// 用假的 OpenAI 相容伺服器回 SSE（跟 m40 一樣），回答可以停在第一段等測試放行。

interface Seen {
  body: { messages: { role: string; content: string }[] }
}

let server: Server
let base = ''
const seen: Seen[] = []
let reply: { parts: string[]; hold?: Promise<void> } = { parts: ['OK'] }
const open = new Set<ServerResponse>()

const read = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', () => resolve(b))
  })

test.beforeAll(async () => {
  server = createServer(async (req, res) => {
    const raw = await read(req)
    if (req.headers.authorization !== 'Bearer sk-good' || (req.url ?? '').split('?')[0] !== '/v1/chat/completions') {
      res.writeHead(404).end('{}')
      return
    }
    seen.push({ body: JSON.parse(raw || '{}') as Seen['body'] })
    const { parts, hold } = reply
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    open.add(res)
    res.on('close', () => open.delete(res))
    for (const [i, p] of parts.entries()) {
      if (i === 1 && hold) await hold
      if (res.destroyed) return
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`)
    }
    res.end('data: [DONE]\n\n')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
test.afterAll(() => {
  for (const r of open) r.destroy()
  server.close()
})

let s: Launched
test.beforeEach(async () => {
  s = await launch()
  seen.length = 0
  reply = { parts: ['OK'] }
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

async function setUp(page: Page) {
  await page.getByTestId('open-settings').click()
  const settings = page.getByTestId('settings-dialog')
  await settings.getByTestId('settings-nav-ai').click()
  await settings.getByTestId('settings-tab-generative').click()
  const panel = settings.getByTestId('ai-generative')
  await panel.getByTestId('ai-generative-base-url').fill(`${base}/v1`)
  await panel.getByTestId('ai-generative-key').fill('sk-good')
  await panel.getByTestId('ai-generative-key-save').click()
  await expect(panel.getByTestId('ai-generative-key-status')).toHaveAttribute('data-saved', 'true')
  await panel.getByTestId('ai-generative-model').fill('test-model')
  await page.keyboard.press('Escape')
  await expect(settings).toBeHidden()
}

const lastTurn = (scope: Locator) => scope.getByTestId('ai-turn').last()

/** 在這個範圍（面板或懸浮視窗）問一個問題，等回答完成。 */
async function ask(scope: Locator, text: string, answer = 'OK') {
  reply = { parts: [answer] }
  await scope.getByTestId('ai-input').fill(text)
  await scope.getByTestId('ai-input').press('Enter')
  await expect(lastTurn(scope)).toHaveAttribute('data-status', 'done')
  await expect(lastTurn(scope)).toContainText(answer)
}

const listItem = (page: Page, title: string) => page.getByTestId('ai-list').getByTestId('ai-list-item').filter({ hasText: title })

test('留存和列表：切換、重新命名、刪除和復原；重開 App 對話還在，回答到一半關掉的當成已停止', async () => {
  const { page } = s
  await setUp(page)
  await createNote(page, '週會', '上市日期延到三月。')
  await page.getByTestId('ai-button').click()
  const panel = page.getByTestId('ai-panel')
  await expect(panel).toHaveAttribute('data-tab', 'page')
  await expect(panel.getByTestId('ai-title')).toContainText('新對話')
  await ask(panel, '第一題', '答一')
  await expect(panel.getByTestId('ai-title')).toContainText('第一題')

  // 新對話：原本那段留在列表裡
  await panel.getByTestId('ai-new').click()
  await expect(panel.getByTestId('ai-turn')).toHaveCount(0)
  // 本來就是空的：不做事
  await panel.getByTestId('ai-new').click()
  await ask(panel, '第二題', '答二')
  await panel.getByTestId('ai-title').click()
  const list = page.getByTestId('ai-list')
  await expect(list.getByTestId('ai-list-title')).toHaveText(['第二題', '第一題'])
  await expect(listItem(page, '第二題')).toHaveAttribute('data-current', 'true')
  await listItem(page, '第一題').getByRole('button').first().click()
  await expect(list).toBeHidden()
  await expect(panel.getByTestId('ai-turn')).toHaveCount(2)
  await expect(panel.getByTestId('ai-turn').first()).toContainText('第一題')

  // 重新命名
  await panel.getByTestId('ai-title').click()
  await listItem(page, '第一題').hover()
  await listItem(page, '第一題').getByTestId('ai-list-rename').click()
  await list.getByTestId('ai-list-rename-input').fill('上市日期')
  await list.getByTestId('ai-list-rename-input').press('Enter')
  await expect(listItem(page, '上市日期')).toBeVisible()
  await expect(panel.getByTestId('ai-title')).toContainText('上市日期')

  // 刪除目前這段：換成列表裡的下一段；可以復原
  await listItem(page, '上市日期').hover()
  await listItem(page, '上市日期').getByTestId('ai-list-delete').click()
  await expect(list.getByTestId('ai-list-title')).toHaveText(['第二題'])
  await expect(panel.getByTestId('ai-title')).toContainText('第二題')
  await page.getByRole('button', { name: '復原' }).click()
  await expect(panel.getByTestId('ai-title')).toContainText('上市日期')
  await panel.getByTestId('ai-title').click()
  await expect(list.getByTestId('ai-list-title')).toHaveText(['第二題', '上市日期'])

  // 再刪一次（「第二題」），不復原：5 秒後真的刪掉
  await listItem(page, '第二題').hover()
  await listItem(page, '第二題').getByTestId('ai-list-delete').click()
  await expect(list.getByTestId('ai-list-title')).toHaveText(['上市日期'])
  await page.keyboard.press('Escape')
  await expect(page.getByRole('button', { name: '復原' })).toBeHidden({ timeout: 10_000 })

  // 全域對話：回答到一半就關掉 App
  await panel.getByTestId('ai-tab-global').click()
  reply = { parts: ['寫到一半', '不會出現'], hold: new Promise<void>(() => {}) }
  await panel.getByTestId('ai-input').fill('很長的問題')
  await panel.getByTestId('ai-input').press('Enter')
  await expect(lastTurn(panel)).toContainText('寫到一半')
  await page.waitForTimeout(500)
  await s.app.close()

  s = await launch(s.userData)
  const again = s.page
  const panel2 = again.getByTestId('ai-panel')
  await expect(panel2).toBeVisible()
  await expect(panel2).toHaveAttribute('data-tab', 'global')
  await expect(panel2.getByTestId('ai-title')).toContainText('很長的問題')
  await expect(panel2.getByTestId('ai-turn').first()).toContainText('很長的問題')
  // 串流中不寫：只有送出時那一次，回答是空的，當成已停止
  await expect(lastTurn(panel2)).toHaveAttribute('data-status', 'stopped')

  await treeItem(again, '週會').click()
  await panel2.getByTestId('ai-tab-page').click()
  await expect(panel2.getByTestId('ai-title')).toContainText('上市日期')
  await expect(panel2.getByTestId('ai-turn')).toHaveCount(2)
  await expect(lastTurn(panel2)).toContainText('答一')
  await panel2.getByTestId('ai-title').click()
  await expect(again.getByTestId('ai-list').getByTestId('ai-list-title')).toHaveText(['上市日期'])
})

test('兩個分頁：全域不跟著文章、頁面跟著；全域勾了「附上」才附、有標記；沒有打開頁面時「頁面」分頁停用', async () => {
  const { page } = s
  await setUp(page)
  await createNote(page, 'B筆記', 'BBB內容')
  await createNote(page, 'A筆記', 'AAA內容')
  await page.keyboard.press('ControlOrMeta+j')
  const panel = page.getByTestId('ai-panel')
  await panel.getByTestId('ai-tab-global').click()
  await expect(panel).toHaveAttribute('data-tab', 'global')

  // 全域：預設不附
  await ask(panel, '一般問題')
  expect(seen[0]!.body.messages[0]!.content).not.toContain('AAA內容')
  await expect(panel.getByTestId('ai-attached')).toHaveCount(0)
  // 勾了才附，回合下面有「附上：A筆記」
  await expect(panel.getByTestId('ai-attach').locator('..')).toContainText('A筆記')
  await panel.getByTestId('ai-attach').check()
  await ask(panel, '這篇在說什麼')
  expect(seen[1]!.body.messages[0]!.content).toContain('AAA內容')
  await expect(panel.getByTestId('ai-attached')).toHaveCount(1)
  await expect(panel.getByTestId('ai-attached')).toContainText('附上：A筆記')
  const globalId = await panel.getByTestId('ai-conversation').getAttribute('data-conversation')

  // 切到別篇：全域對話不變，「附上」換成那一篇
  await treeItem(page, 'B筆記').click()
  await expect(panel.getByTestId('ai-conversation')).toHaveAttribute('data-conversation', globalId!)
  await expect(panel.getByTestId('ai-turn')).toHaveCount(4)
  await expect(panel.getByTestId('ai-attach').locator('..')).toContainText('B筆記')
  await expect(panel.getByTestId('ai-attach')).toBeChecked()

  // 頁面分頁：這一頁的對話，一律附上，不顯示標記
  await panel.getByTestId('ai-tab-page').click()
  await expect(panel.getByTestId('ai-context')).toContainText('B筆記')
  await expect(panel.getByTestId('ai-turn')).toHaveCount(0)
  await expect(panel.getByTestId('ai-attach')).toHaveCount(0)
  await ask(panel, 'B的問題')
  expect(seen[2]!.body.messages[0]!.content).toContain('BBB內容')
  await expect(panel.getByTestId('ai-attached')).toHaveCount(0)
  // 換到 A：A 沒有頁面對話，是空的；回到 B 是剛剛那段
  await treeItem(page, 'A筆記').click()
  await expect(panel.getByTestId('ai-context')).toContainText('A筆記')
  await expect(panel.getByTestId('ai-turn')).toHaveCount(0)
  await treeItem(page, 'B筆記').click()
  await expect(panel.getByTestId('ai-turn')).toHaveCount(2)

  // 列表只有這一頁的對話
  await panel.getByTestId('ai-title').click()
  await expect(page.getByTestId('ai-list').getByTestId('ai-list-title')).toHaveText(['B的問題'])
  await page.keyboard.press('Escape')

  // 頁面標題列的「AI」按鈕一律到「頁面」分頁；Ctrl/⌘+J 回到上次的分頁
  await panel.getByTestId('ai-tab-global').click()
  await page.getByTestId('ai-button').click()
  await expect(panel).toHaveAttribute('data-tab', 'page')
  await panel.getByTestId('ai-tab-global').click()
  await page.keyboard.press('ControlOrMeta+j')
  await expect(panel).toBeHidden()
  await page.keyboard.press('ControlOrMeta+j')
  await expect(panel).toHaveAttribute('data-tab', 'global')

  // 沒有打開頁面（我的任務）：「頁面」分頁停用，全域照常
  await page.getByTestId('open-my-tasks').first().click()
  await expect(panel.getByTestId('ai-turn')).toHaveCount(4)
  await expect(panel.getByTestId('ai-attach')).toHaveCount(0)
  await panel.getByTestId('ai-tab-page').click()
  await expect(panel.getByTestId('ai-page-off')).toBeVisible()
  await expect(panel.getByTestId('ai-input')).toHaveCount(0)

  // 指令面板的「新的 AI 對話」：「頁面」分頁不能用時在「全域」開新對話
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByTestId('palette-input').fill('new ai chat')
  await page.keyboard.press('Enter')
  await expect(panel).toHaveAttribute('data-tab', 'global')
  await expect(panel.getByTestId('ai-turn')).toHaveCount(0)
  await panel.getByTestId('ai-title').click()
  await expect(page.getByTestId('ai-list').getByTestId('ai-list-title')).toHaveText(['一般問題'])
})

test('懸浮視窗：存成全域對話；每次打開是新對話，下面有最近的對話；停靠到側邊是同一段，回答繼續跑', async () => {
  const { page } = s
  await setUp(page)
  await createNote(page, '筆記')
  const quick = page.getByTestId('ai-quick')
  const openQuick = async () => {
    await page.keyboard.press('ControlOrMeta+p')
    await expect(page.getByTestId('switcher-input')).toBeVisible()
    await page.keyboard.press('ControlOrMeta+p')
    await expect(quick).toBeVisible()
  }

  await openQuick()
  await expect(quick.getByTestId('ai-quick-recent')).toHaveCount(0)
  await ask(quick, '快問一', '快答一')
  // 不小心關掉，馬上再打開：回到剛剛那一段
  await page.keyboard.press('Escape')
  await expect(quick).toBeHidden()
  await openQuick()
  await expect(quick.getByTestId('ai-turn')).toHaveCount(2)

  // 新對話：下面列出最近的全域對話，點了接著聊
  await quick.getByTestId('ai-quick-new').click()
  await expect(quick.getByTestId('ai-turn')).toHaveCount(0)
  await expect(quick.getByTestId('ai-quick-recent-item')).toHaveText([/快問一/])
  await quick.getByTestId('ai-quick-recent-item').first().click()
  await expect(quick.getByTestId('ai-turn')).toHaveCount(2)
  await quick.getByTestId('ai-quick-new').click()

  // 回答到一半停靠到側邊：同一段對話，回答繼續跑
  let release!: () => void
  reply = { parts: ['前半', '後半'], hold: new Promise<void>((r) => (release = r)) }
  await quick.getByTestId('ai-input').fill('快問二')
  await quick.getByTestId('ai-input').press('Enter')
  await expect(lastTurn(quick)).toContainText('前半')
  const id = await quick.getAttribute('data-conversation')
  expect(id).toBeTruthy()
  await quick.getByTestId('ai-quick-to-panel').click()
  await expect(quick).toBeHidden()
  const panel = page.getByTestId('ai-panel')
  await expect(panel).toHaveAttribute('data-tab', 'global')
  await expect(panel.getByTestId('ai-conversation')).toHaveAttribute('data-conversation', id!)
  await expect(lastTurn(panel)).toHaveAttribute('data-status', 'streaming')
  // 列表上有轉圈的記號
  await panel.getByTestId('ai-title').click()
  await expect(listItem(page, '快問二')).toHaveAttribute('data-busy', 'true')
  await expect(page.getByTestId('ai-list').getByTestId('ai-list-title')).toHaveText(['快問二', '快問一'])
  await page.keyboard.press('Escape')
  release()
  await expect(lastTurn(panel)).toHaveAttribute('data-status', 'done')
  await expect(lastTurn(panel)).toContainText('前半後半')
})

test('永久刪除頁面：它的頁面對話刪掉（垃圾桶裡時還在）；設定裡的數量和「刪除全部對話」', async () => {
  const { page } = s
  await setUp(page)
  await createNote(page, '要刪的', '這篇會被刪掉。')
  await page.getByTestId('ai-button').click()
  const panel = page.getByTestId('ai-panel')
  await ask(panel, '頁面上的問題')
  await panel.getByTestId('ai-tab-global').click()
  await panel.getByTestId('ai-attach').check()
  await ask(panel, '全域的問題')
  await expect(panel.getByTestId('ai-attached')).toContainText('要刪的')

  // 移到垃圾桶：對話留著，打開垃圾桶裡的頁面照常看得到
  await treeItem(page, '要刪的').click({ button: 'right' })
  await page.getByRole('menuitem', { name: '移到垃圾桶' }).click()
  await page.getByTestId('trash-toggle').click()
  const trashItem = page.getByTestId('trash-item').filter({ hasText: '要刪的' })
  await trashItem.getByRole('button', { name: '要刪的' }).click()
  await panel.getByTestId('ai-tab-page').click()
  await expect(panel.getByTestId('ai-context')).toContainText('要刪的')
  await expect(panel.getByTestId('ai-turn')).toHaveCount(2)

  // 永久刪除：頁面對話刪掉；全域對話不動，「附上」的標記留著
  await trashItem.hover()
  await trashItem.getByRole('button', { name: '永久刪除' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '永久刪除' }).click()
  await expect(trashItem).toHaveCount(0)
  await panel.getByTestId('ai-tab-global').click()
  await expect(panel.getByTestId('ai-attached')).toContainText('要刪的')

  await page.getByTestId('open-settings').click()
  const settings = page.getByTestId('settings-dialog')
  await settings.getByTestId('settings-nav-ai').click()
  await settings.getByTestId('settings-tab-generative').click()
  await expect(settings.getByTestId('ai-chats-count')).toHaveAttribute('data-count', '1')
  await settings.getByTestId('ai-chats-delete-all').click()
  await page.getByTestId('ai-chats-delete-all-confirm').click()
  await expect(settings.getByTestId('ai-chats-count')).toHaveAttribute('data-count', '0')
  await expect(page.getByRole('alertdialog')).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(settings).toBeHidden()
  await expect(panel.getByTestId('ai-turn')).toHaveCount(0)
  await expect(panel.getByTestId('ai-title')).toContainText('新對話')
})

test('多個視窗共用同一份對話：一個視窗送出、刪除，另一個視窗的列表跟著更新', async () => {
  const { app, page } = s
  await setUp(page)
  await createNote(page, '共用筆記')
  await treeItem(page, '共用筆記').click({ button: 'right' })
  const [win2] = await Promise.all([app.waitForEvent('window'), page.getByTestId('tree-open-window').click()])
  await win2.locator('[data-region="app"]').waitFor({ timeout: 30_000 })
  const panel1 = page.getByTestId('ai-panel')
  await page.getByTestId('ai-button').click()
  await ask(panel1, '第一個視窗問的')

  // 第二個視窗：讀到同一段（存在同一個 IndexedDB）
  await win2.getByTestId('ai-button').click()
  const panel2 = win2.getByTestId('ai-panel')
  await expect(panel2.getByTestId('ai-title')).toContainText('第一個視窗問的')
  await expect(panel2.getByTestId('ai-turn')).toHaveCount(2)

  // 第二個視窗開新對話；第一個視窗的列表跟著多一段
  await panel2.getByTestId('ai-new').click()
  await ask(panel2, '第二個視窗問的')
  await panel1.getByTestId('ai-title').click()
  await expect(page.getByTestId('ai-list').getByTestId('ai-list-title')).toHaveText(['第二個視窗問的', '第一個視窗問的'])
  await page.keyboard.press('Escape')

  // 第一個視窗刪掉（不復原）：時間到之後，第二個視窗的列表也少一段
  await panel1.getByTestId('ai-title').click()
  const item = listItem(page, '第二個視窗問的')
  await item.hover()
  await item.getByTestId('ai-list-delete').click()
  await page.keyboard.press('Escape')
  await panel2.getByTestId('ai-title').click()
  await expect(win2.getByTestId('ai-list').getByTestId('ai-list-title')).toHaveText(['第一個視窗問的'], { timeout: 10_000 })
})
