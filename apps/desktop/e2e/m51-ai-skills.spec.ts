import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test, type Page } from '@playwright/test'
import { strToU8, zipSync } from 'fflate'
import { removeRelayData, startRelay } from '../../../packages/sync-client/testing/relay'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, joinRoom, newAccount, settle, startSync, treeItem } from './helpers'

// AI 對話的 skill：設定「這台裝置 › AI › Skill」裝一包 zip（像 GitHub 的 Download ZIP：最上層多一層資料夾，
// skill 在 skills/<名稱>/SKILL.md）；對話時模型呼叫 use_skill 拿到說明和檔案清單，再用 read_skill_file 讀檔案，
// 畫面上列出用了哪個 skill、讀了哪個檔案。AI 面板輸入框下面的「Skill」可以暫停、個別開關；
// 搬到工作區（同步）之後內容是 blob、清單在工作區文件。關掉、移除之後模型就看不到。
// 假的伺服器當生成模型（OpenAI 相容）：有 use_skill 工具時先載入 skill、再讀一個檔案、最後回答。

type Msg = { role: string; content: unknown; tool_calls?: unknown[]; tool_call_id?: string }
interface Seen {
  body: { tools?: { function: { name: string } }[]; messages?: Msg[] }
}

let server: Server
let base = ''
const seen: Seen[] = []

const read = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', () => resolve(b))
  })

const GUIDE = 'guides/css/style-parent-with-has.md'
const skillZip = () => ({
  name: 'web-skills-main.zip',
  mimeType: 'application/zip',
  buffer: Buffer.from(
    zipSync({
      'web-skills-main/README.md': strToU8('# 這是 repo 的說明'),
      'web-skills-main/skills/modern-web/SKILL.md': strToU8(
        '---\nname: modern-web\ndescription: |\n  Modern web platform best practices. Use for HTML, CSS and client-side JS questions,\n  and to check whether a technique is outdated.\n---\n\n# Modern Web\n\nRun `npx modern-web search "<query>"` to find a guide.\n',
      ),
      [`web-skills-main/skills/modern-web/${GUIDE}`]: strToU8('# Style a parent with :has()\n\nUse `.field:has(:user-invalid)` instead of toggling classes with JavaScript.'),
      'web-skills-main/skills/modern-web/assets/logo.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0xff]),
      'web-skills-main/skills/extensions/SKILL.md': strToU8('---\nname: extensions\ndescription: Build browser extensions with Manifest V3.\n---\nUse MV3.'),
    }),
  ),
})

test.beforeAll(async () => {
  server = createServer(async (req, res) => {
    const raw = await read(req)
    const u = new URL(req.url ?? '/', 'http://x')
    const body = (raw ? JSON.parse(raw) : {}) as Seen['body']
    const json = (status: number, v: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v))
    if (req.headers.authorization !== 'Bearer sk-good') return json(401, { error: { message: 'invalid api key' } })
    if (u.pathname !== '/v1/chat/completions') return json(404, {})
    seen.push({ body })
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const ev = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`
    const call = (id: string, name: string, args: unknown) => {
      res.write(ev({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] }))
      res.write(ev({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }))
      res.end('data: [DONE]\n\n')
    }
    const say = (text: string) => {
      res.write(ev({ choices: [{ delta: { content: text } }] }))
      res.end('data: [DONE]\n\n')
    }
    const hasSkillTool = !!body.tools?.some((t) => t.function.name === 'use_skill')
    const results = (body.messages ?? []).filter((m) => m.role === 'tool').length
    if (!hasSkillTool) return say('沒有 skill。')
    if (results === 0) return call('call_1', 'use_skill', { name: 'modern-web' })
    if (results === 1) return call('call_2', 'read_skill_file', { skill: 'modern-web', path: GUIDE })
    say('這個做法過時了，現在可以用 **:has()**（modern-web）。')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
test.afterAll(() => server.close())

let s: Launched
test.beforeEach(async () => {
  s = await launch()
  seen.length = 0
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

async function openAi(page: Page, tab: 'generative' | 'skills') {
  const settings = page.getByTestId('settings-dialog')
  if (!(await settings.isVisible())) await page.getByTestId('open-settings').click()
  await settings.getByTestId('settings-nav-ai').click()
  await settings.getByTestId(`settings-tab-${tab}`).click()
  return settings
}

async function setUpGenerative(page: Page) {
  const panel = (await openAi(page, 'generative')).getByTestId('ai-generative')
  await panel.getByTestId('ai-generative-base-url').fill(`${base}/v1`)
  await panel.getByTestId('ai-generative-key').fill('sk-good')
  await panel.getByTestId('ai-generative-key-save').click()
  await expect(panel.getByTestId('ai-generative-key-status')).toHaveAttribute('data-saved', 'true')
  await panel.getByTestId('ai-generative-model').fill('test-model')
}

const lastTurn = (scope: ReturnType<Page['getByTestId']>) => scope.getByTestId('ai-turn').last()

async function ask(page: Page, text: string) {
  const ai = page.getByTestId('ai-panel')
  await ai.getByTestId('ai-input').fill(text)
  await ai.getByTestId('ai-input').press('Enter')
  const answer = lastTurn(ai)
  await expect(answer).toHaveAttribute('data-status', 'done')
  return answer
}

test('Skill：從 zip 安裝；模型載入 skill、讀檔案再回答；AI 面板上暫停、個別開關；同步到工作區後照樣能用；移除後模型看不到', async () => {
  const { page } = s
  await setUpGenerative(page)
  const settings = await openAi(page, 'skills')
  const panel = settings.getByTestId('ai-skills')
  await expect(panel.getByTestId('ai-skills-empty')).toBeVisible()
  await panel.getByTestId('ai-skills-file').setInputFiles(skillZip())
  // zip 裡兩個有 SKILL.md 的資料夾各裝成一個；圖片略過
  await expect(panel.getByTestId('ai-skill')).toHaveCount(2)
  const web = panel.locator('[data-testid="ai-skill"][data-skill="modern-web"]')
  await expect(web).toHaveAttribute('data-enabled', 'true')
  await expect(web).toContainText('Modern web platform best practices.')
  await expect(web.getByTestId('ai-skill-files')).toHaveAttribute('data-count', '1')
  await expect(panel.locator('[data-testid="ai-skill"][data-skill="extensions"]').getByTestId('ai-skill-files')).toHaveAttribute('data-count', '0')
  await page.keyboard.press('Escape')
  await expect(settings).toBeHidden()

  await page.getByTestId('ai-button').click()
  const ai = page.getByTestId('ai-panel')
  await expect(ai.getByTestId('ai-skills-chip')).toHaveAttribute('data-count', '2')
  const answer = await ask(page, '書上說要用 JS 切換父元素的 class，這過時了嗎？')
  await expect(answer.locator('strong')).toHaveText(':has()')
  const uses = answer.getByTestId('ai-skill-use')
  await expect(uses).toHaveCount(2)
  await expect(uses.nth(0)).toHaveAttribute('data-status', 'done')
  await expect(uses.nth(0)).toHaveAttribute('data-skill', 'modern-web')
  await expect(uses.nth(0)).toHaveAttribute('data-path', '')
  await expect(uses.nth(1)).toHaveAttribute('data-status', 'done')
  await expect(uses.nth(1)).toHaveAttribute('data-path', GUIDE)

  // 請求：系統提示只列名稱和說明；use_skill 的結果有正文和檔案清單；read_skill_file 的結果是檔案內容
  expect(seen).toHaveLength(3)
  expect(seen[0]!.body.tools!.map((t) => t.function.name)).toEqual(['use_skill', 'read_skill_file'])
  const system = String(seen[0]!.body.messages![0]!.content)
  expect(system).toContain('- modern-web: Modern web platform best practices.')
  expect(system).toContain('- extensions: Build browser extensions with Manifest V3.')
  expect(system).not.toContain('npx modern-web search')
  const loaded = String(seen[1]!.body.messages!.at(-1)!.content)
  expect(seen[1]!.body.messages!.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'call_1' })
  expect(loaded).toContain('npx modern-web search')
  expect(loaded).toContain('cannot run commands')
  expect(loaded).toContain(`- ${GUIDE}`)
  expect(loaded).not.toContain('logo.png')
  expect(String(seen[2]!.body.messages!.at(-1)!.content)).toContain('.field:has(:user-invalid)')

  // 重開 App：skill 還在，回答上「用了什麼」也還在
  await page.reload()
  await expect(page.getByTestId('ai-panel').getByTestId('ai-skill-use')).toHaveCount(2)
  const chip = page.getByTestId('ai-panel').getByTestId('ai-skills-chip')
  await expect(chip).toHaveAttribute('data-count', '2')

  // 暫停：AI 面板上點「Skill」直接切換；暫停時不帶工具、系統提示不提 skill，skill 和開關都還在
  await chip.click()
  const menu = page.getByTestId('ai-skills-menu')
  await expect(menu.getByTestId('ai-skills-menu-item')).toHaveCount(2)
  await menu.getByTestId('ai-skills-pause').click()
  await expect(chip).toHaveAttribute('data-paused', 'true')
  await expect(chip).toHaveAttribute('data-count', '0')
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  seen.length = 0
  await expect(await ask(page, '暫停時問')).toContainText('沒有 skill。')
  expect(seen).toHaveLength(1)
  expect(seen[0]!.body.tools).toBeUndefined()
  expect(String(seen[0]!.body.messages![0]!.content)).not.toContain('<skills>')
  // 恢復；順便在選單裡關掉 extensions（只關這一個）
  await chip.click()
  await menu.getByTestId('ai-skills-pause').click()
  await expect(chip).toHaveAttribute('data-paused', 'false')
  await menu.locator('[data-skill="extensions"]').getByTestId('ai-skills-menu-toggle').click()
  await expect(chip).toHaveAttribute('data-count', '1')

  // 同步到工作區：從選單打開設定，把 modern-web 搬到工作區；內容變成 blob、清單在工作區文件裡，照樣能用
  await menu.getByTestId('ai-skills-manage').click()
  const again = page.getByTestId('settings-dialog').getByTestId('ai-skills')
  const row = (id: string) => again.locator(`[data-testid="ai-skill"][data-skill="${id}"]`)
  await expect(row('extensions')).toHaveAttribute('data-enabled', 'false')
  await expect(row('modern-web')).toHaveAttribute('data-scope', 'device')
  await row('modern-web').getByTestId('ai-skill-share').click()
  await expect(row('modern-web')).toHaveAttribute('data-scope', 'workspace')
  await expect(row('modern-web')).toHaveAttribute('data-enabled', 'true')
  await expect(row('modern-web').getByTestId('ai-skill-files')).toHaveAttribute('data-count', '1')
  await expect(again.getByTestId('ai-skill')).toHaveCount(2)
  await page.getByTestId('settings-dialog').focus()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('settings-dialog')).toBeHidden()
  // 重開 App：工作區的 skill 從文件和 blob 讀回來
  await page.reload()
  await expect(page.getByTestId('ai-panel').getByTestId('ai-skills-chip')).toHaveAttribute('data-count', '1')
  seen.length = 0
  const shared = await ask(page, '用同步的 skill 再問一次')
  await expect(shared.getByTestId('ai-skill-use')).toHaveCount(2)
  await expect(shared.getByTestId('ai-skill-use').nth(1)).toHaveAttribute('data-status', 'done')
  expect(seen).toHaveLength(3)
  expect(String(seen[0]!.body.messages![0]!.content)).not.toContain('- extensions:')
  expect(String(seen[2]!.body.messages!.at(-1)!.content)).toContain('.field:has(:user-invalid)')

  // 直接裝到工作區；在這台裝置關掉它只是這台裝置的設定
  await page.getByTestId('ai-panel').getByTestId('ai-skills-chip').click()
  await page.getByTestId('ai-skills-menu').getByTestId('ai-skills-manage').click()
  await again.getByTestId('ai-skills-target-workspace').click()
  await row('extensions').getByTestId('ai-skill-remove').click()
  await page.getByTestId('ai-skill-remove-confirm').click()
  await expect(again.getByTestId('ai-skill')).toHaveCount(1)
  await again.getByTestId('ai-skills-file').setInputFiles(skillZip())
  await expect(again.getByTestId('ai-skill')).toHaveCount(2)
  await expect(row('extensions')).toHaveAttribute('data-scope', 'workspace')
  // 移除工作區的 skill：兩個都移掉之後對話不帶 skill，「Skill」也不顯示了
  for (const id of ['extensions', 'modern-web']) {
    await row(id).getByTestId('ai-skill-remove').click()
    await page.getByTestId('ai-skill-remove-confirm').click()
    await expect(row(id)).toHaveCount(0)
  }
  await expect(again.getByTestId('ai-skills-empty')).toBeVisible()
  // 確認的對話框關掉、焦點回到設定之後再按 Esc（不然 Esc 會落在正在關的對話框上）
  await expect(page.getByTestId('ai-skill-remove-confirm')).toBeHidden()
  await page.getByTestId('settings-dialog').focus()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('settings-dialog')).toBeHidden()
  await expect(page.getByTestId('ai-panel').getByTestId('ai-skills-chip')).toHaveCount(0)
  seen.length = 0
  const plain = await ask(page, '再問一次')
  await expect(plain).toContainText('沒有 skill。')
  expect(seen).toHaveLength(1)
  expect(seen[0]!.body.tools).toBeUndefined()
  expect(String(seen[0]!.body.messages![0]!.content)).not.toContain('<skills>')
})

test('Skill 同步：一台裝到工作區，另一台透過 Relay 拿到清單和內容；在另一台關掉不影響第一台', async () => {
  test.setTimeout(120_000)
  const relay = await startRelay()
  const b = await launch()
  try {
    const a = s.page
    await createNote(a, '共同筆記', '內容')
    await settle(a)
    const settingsA = await openAi(a, 'skills')
    const panelA = settingsA.getByTestId('ai-skills')
    await panelA.getByTestId('ai-skills-target-workspace').click()
    await panelA.getByTestId('ai-skills-file').setInputFiles(skillZip())
    await expect(panelA.locator('[data-testid="ai-skill"][data-scope="workspace"]')).toHaveCount(2)
    await settingsA.focus()
    await a.keyboard.press('Escape')
    await expect(settingsA).toBeHidden()
    const me = newAccount('小明')
    await startSync(a, relay.url, me)

    await joinRoom(b.page, relay.url, me, '加入的工作區')
    await expect(treeItem(b.page, '共同筆記')).toBeVisible()
    const panelB = (await openAi(b.page, 'skills')).getByTestId('ai-skills')
    const web = panelB.locator('[data-testid="ai-skill"][data-skill="modern-web"]')
    // 清單跟著工作區文件來，內容（blob）下載到之後才列成可以用的
    await expect(web).toHaveAttribute('data-scope', 'workspace', { timeout: 30_000 })
    await expect(web).toContainText('Modern web platform best practices.')
    await expect(web.getByTestId('ai-skill-files')).toHaveAttribute('data-count', '1')
    await expect(panelB.getByTestId('ai-skill')).toHaveCount(2)
    // B 關掉 modern-web：只是 B 這台的設定
    await web.getByTestId('ai-skill-enabled').click()
    await expect(web).toHaveAttribute('data-enabled', 'false')
    await settle(b.page)
    const again = (await openAi(a, 'skills')).getByTestId('ai-skills')
    await expect(again.locator('[data-testid="ai-skill"][data-skill="modern-web"]')).toHaveAttribute('data-enabled', 'true')
    // A 從工作區移除 extensions：B 也沒了
    await again.locator('[data-testid="ai-skill"][data-skill="extensions"]').getByTestId('ai-skill-remove').click()
    await a.getByTestId('ai-skill-remove-confirm').click()
    await expect(panelB.locator('[data-testid="ai-skill"][data-skill="extensions"]')).toHaveCount(0)
    await expect(panelB.getByTestId('ai-skill')).toHaveCount(1)
  } finally {
    await b.app.close()
    cleanup(b.userData)
    await relay.stop()
    removeRelayData(relay.data)
  }
})
