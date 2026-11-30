import { expect, test } from '@playwright/test'
import { startFakeGitHub, type FakeGitHub } from '../../../packages/github-bridge/testing/fake-github'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor, settle, treeItem } from './helpers'

let gh: FakeGitHub
let s: Launched
test.beforeEach(async () => {
  gh = await startFakeGitHub()
  s = await launch(undefined, { SD_GITHUB_API: gh.url })
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
  await gh.close()
})

test('GitHub：設定 repo 和 token、推送、再推送、從 GitHub 匯入成新的工作區', async () => {
  const { page } = s
  const repo = 'me/notes'
  gh.createRepo(repo)
  gh.commitFile(repo, 'README.md', '我自己寫的 README')

  await createNote(page, '推送測試', '# 第一版')
  await settle(page)

  await page.getByTestId('workspace-switcher').click()
  await page.getByTestId('github-settings').click()
  const dlg = page.getByTestId('github-dialog')
  await expect(dlg.getByTestId('github-push')).toBeDisabled()
  await dlg.getByTestId('github-repo').fill(`https://github.com/${repo}`)
  await dlg.getByTestId('github-token').fill(gh.token)
  await dlg.getByTestId('github-save').click()
  await expect(dlg.getByTestId('github-repo')).toHaveValue(repo)
  await expect(dlg.getByTestId('github-token')).toHaveAttribute('placeholder', /已儲存/)

  await dlg.getByTestId('github-push').click()
  await expect(page.getByText(/已推送/)).toBeVisible()
  await expect(dlg.getByTestId('github-last-push')).toBeVisible()
  expect(gh.files(repo)?.get('推送測試.md')).toBe('# 第一版')
  expect(gh.files(repo)?.get('README.md')).toBe('我自己寫的 README')

  // 沒改就再推：已經是最新的
  await dlg.getByTestId('github-push').click()
  await expect(page.getByText('GitHub 上已經是最新的')).toBeVisible()
  expect(gh.commitCount(repo)).toBe(2) // README + 第一次推送
  await page.keyboard.press('Escape')

  // 修改後再推
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('\n第二版')
  await settle(page)
  await page.getByTestId('workspace-switcher').click()
  await page.getByTestId('github-settings').click()
  await dlg.getByTestId('github-push').click()
  await expect(page.getByText(/已推送/).first()).toBeVisible()
  await expect.poll(() => gh.files(repo)?.get('推送測試.md')).toBe('# 第一版\n第二版')
  await page.keyboard.press('Escape')

  // 從 GitHub 匯入成新的工作區
  await page.getByTestId('workspace-switcher').click()
  await page.getByTestId('github-import').click()
  const imp = page.getByTestId('github-import-dialog')
  await imp.getByTestId('github-import-repo').fill(repo)
  await imp.getByTestId('github-import-token').fill(gh.token)
  await imp.getByTestId('github-import-submit').click()
  await expect(imp).toBeHidden()
  await expect(page.getByTestId('workspace-name')).toHaveText('notes')
  await expect(treeItem(page, '推送測試')).toBeVisible()
  await treeItem(page, '推送測試').click()
  await expect(editor(page)).toContainText('第二版')
})

test('GitHub：token 錯誤時顯示清楚的訊息', async () => {
  const { page } = s
  gh.createRepo('me/secret')
  await createNote(page, '筆記', '內容')
  await page.getByTestId('workspace-switcher').click()
  await page.getByTestId('github-settings').click()
  const dlg = page.getByTestId('github-dialog')
  await dlg.getByTestId('github-repo').fill('me/secret')
  await dlg.getByTestId('github-token').fill('wrong-token')
  await dlg.getByTestId('github-save').click()
  await dlg.getByTestId('github-push').click()
  await expect(dlg.getByTestId('github-last-error')).toContainText('token')
})
