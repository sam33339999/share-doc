import { expect, test } from '@playwright/test'

test('Database：formula 在 wasm 裡計算，重新整理後還在', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('new-database').click()
  await page.getByTestId('note-title').fill('預算')
  await page.getByTestId('add-prop').click()
  await page.getByTestId('prop-name').fill('金額')
  await page.getByTestId('prop-type').click()
  await page.getByRole('option', { name: '數字', exact: true }).click()
  await page.getByTestId('prop-save').click()
  await page.getByTestId('add-prop').click()
  await page.getByTestId('prop-name').fill('含稅')
  // 選單剛打開的那一瞬間點選項，Firefox 偶爾不會選到（選單還開著）：沒選到就再點一次
  await expect(async () => {
    const option = page.getByRole('option', { name: '公式', exact: true })
    if (!(await option.isVisible())) await page.getByTestId('prop-type').click()
    await option.click({ timeout: 2000 })
    await expect(page.getByTestId('formula-input')).toBeVisible({ timeout: 2000 })
  }).toPass()
  await page.getByTestId('formula-input').fill('round(prop("金額") * 1.05)')
  await expect(page.getByTestId('formula-status')).toContainText('公式正確')
  await page.getByTestId('prop-save').click()

  await page.getByTestId('new-row').click()
  await page.getByTestId('row-title').fill('機票')
  await page.keyboard.press('Escape')
  const row = page.getByTestId('table-row').first()
  const amount = row.getByRole('cell').nth(1).locator('input')
  await amount.fill('1000')
  await amount.press('Enter')
  await expect(row.getByRole('cell').nth(2)).toHaveText('1050')

  await page.waitForTimeout(300)
  await page.reload()
  await expect(page.getByTestId('table-row').first().getByRole('cell').nth(2)).toHaveText('1050')
})
