#!/usr/bin/env node
// Claude Code 的 Stop hook：結束回合前，確認這次的改動有沒有照 CHANGELOG.md / CLAUDE.md 的規則寫更新紀錄、要不要進版。
//
// 檢查範圍 = 還沒 commit 的改動 + 還沒 push 的 commit（也就是「這次的工作」）。
// - 改了使用者看得到的程式碼，「未發布」卻沒有新增項目 → 擋下來（decision: block），請 Claude 補寫或說明為什麼不用寫
//   （已經 pnpm release、還沒 push 時，新版本段落裡的項目也算有寫）
// - 各處版本號不一致 → 擋下來
// - 「未發布」有內容 → 不擋，提示要不要進版、建議 patch 還是 minor（發布由使用者決定）
// 第二次結束（stop_hook_active）一律放行，避免無限循環：Claude 說明不需要寫的理由後就能結束。
//
// 手動檢查：node scripts/hooks/changelog-check.mjs（在終端機執行時印文字；會被擋下時 exit code 是 1）
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 用腳本自己的位置找 repo 根目錄（hook 執行時的工作目錄不一定在 repo 裡）
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const git = (...args) => {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return ''
  }
}

// Claude Code 會從 stdin 傳 JSON 進來；在終端機直接執行時 stdin 是鍵盤，不讀（否則會一直等到 Ctrl+D）
let input = {}
if (!process.stdin.isTTY) {
  try {
    input = JSON.parse(readFileSync(0, 'utf8') || '{}')
  } catch {
    /* 沒有內容也能跑 */
  }
}
/** 在終端機直接執行（不是 Claude Code 呼叫）：印人看得懂的文字。 */
const human = process.stdout.isTTY

/** 使用者看得到的程式碼：App、各套件和 Rust crate 的原始碼（測試、文件、腳本、CI 不算）。 */
function userFacing(path) {
  if (/(^|\/)(test|tests|e2e|e2e-packaged|testing|__snapshots__)\//.test(path)) return false
  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(path)) return false
  if (/\/generated\//.test(path)) return false
  return /^(apps\/[^/]+\/(src|electron-builder\.yml)|packages\/[^/]+\/src|crates\/[^/]+\/src)\b/.test(path) || /^packages\/i18n\/src\/locales\//.test(path)
}

// ── 這次的改動 ──
const upstream = git('rev-parse', '--abbrev-ref', '@{upstream}').trim()
const base = upstream ? git('merge-base', 'HEAD', upstream).trim() : ''
const changed = new Set(
  [
    ...(base ? git('diff', '--name-only', base, 'HEAD').split('\n') : []),
    ...git('diff', '--name-only', 'HEAD').split('\n'), // 還沒 commit（含 staged）
    ...git('ls-files', '--others', '--exclude-standard').split('\n'), // 新檔案
  ].filter(Boolean),
)
const code = [...changed].filter(userFacing)

// ── CHANGELOG 的「未發布」──
const UNRELEASED = '## [未發布]'
const section = (text) => {
  const i = text.indexOf(UNRELEASED)
  if (i < 0) return ''
  const rest = text.slice(i + UNRELEASED.length)
  const j = rest.indexOf('\n## [')
  return j < 0 ? rest : rest.slice(0, j)
}
const bullets = (text) => text.split('\n').filter((l) => /^\s*[-*]\s+\S/.test(l))
const entries = (text) => bullets(section(text))
/** 每個版本段落（`## [0.8.0] - …` → 內容），「未發布」除外。 */
const releases = (text) => {
  const out = new Map()
  const parts = text.split(/\n(?=## \[)/)
  for (const p of parts) {
    const h = /^## \[([^\]]+)\]/.exec(p)
    if (h && h[1] !== '未發布') out.set(h[1], p)
  }
  return out
}
const now = readFileSync(join(root, 'CHANGELOG.md'), 'utf8')
const before = base ? git('show', `${base}:CHANGELOG.md`) : git('show', 'HEAD:CHANGELOG.md')
const nowEntries = entries(now)
// 這次寫的 = 「未發布」新增的項目 + 這次才發布的版本段落裡的項目（pnpm release 會把「未發布」搬進新版本，還沒 push 時也要算）
const beforeReleases = releases(before)
const newlyReleased = [...releases(now)].filter(([v]) => !beforeReleases.has(v)).flatMap(([, body]) => bullets(body))
const beforeEntries = new Set([...entries(before), ...[...beforeReleases.values()].flatMap(bullets)])
const added = [...nowEntries, ...newlyReleased].filter((l) => !beforeEntries.has(l))

// ── 版本號 ──
let versionError = ''
try {
  execFileSync('node', [join(root, 'scripts', 'version.mjs'), 'check'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
} catch (e) {
  versionError = String(e.stderr || e.message).trim()
}

const out = (o) => {
  if (human) {
    if (o.decision === 'block') console.log(`❌ 結束時會被擋下來：\n\n${o.reason}`)
    else if (o.systemMessage) console.log(`✅ 通過\n${o.systemMessage}`)
    else console.log('✅ 通過：沒有需要寫更新紀錄的改動，「未發布」也是空的')
    process.exit(o.decision === 'block' ? 1 : 0)
  }
  process.stdout.write(JSON.stringify(o))
  process.exit(0)
}

const problems = []
if (code.length && added.length === 0) {
  const list = code.slice(0, 8).map((p) => `  - ${p}`).join('\n') + (code.length > 8 ? `\n  - …還有 ${code.length - 8} 個` : '')
  problems.push(
    `這次改了使用者看得到的程式碼，但 CHANGELOG.md 的「未發布」沒有新增項目：\n${list}\n` +
      '依 CLAUDE.md 的規則，請在「未發布」對應的分類（新增 / 變更 / 修正 / 移除 / 安全性 / 開發）補一行「使用者會注意到什麼」。' +
      '如果這些改動使用者完全感覺不到（純重構、只改註解），說明理由即可，不用寫。',
  )
}
if (versionError) problems.push(`版本號不一致：\n${versionError}\n請用 pnpm release 或修正各處的 version，不要手動只改一處。`)

if (problems.length && !input.stop_hook_active) {
  out({ decision: 'block', reason: `【更新紀錄檢查】\n${problems.join('\n\n')}` })
}

// 不擋：「未發布」有內容時，提示要不要進版
if (nowEntries.length) {
  const kinds = {}
  let current = ''
  for (const line of section(now).split('\n')) {
    const h = /^###\s+(.+)/.exec(line)
    if (h) current = h[1].trim()
    else if (/^\s*[-*]\s+\S/.test(line)) kinds[current] = (kinds[current] ?? 0) + 1
  }
  const summary = Object.entries(kinds).map(([k, n]) => `${k} ${n}`).join('、')
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
  const major = Number(version.split('.')[0])
  const userVisible = Object.keys(kinds).some((k) => k !== '開發')
  let advice
  if (!userVisible) advice = '只有「開發」類的改動，可以先不發布。'
  else if (kinds['移除'] && major >= 1) advice = '有「移除」：建議 pnpm release major。'
  else if (kinds['新增'] || kinds['變更'] || kinds['移除']) advice = `有新功能或行為改變：建議 pnpm release minor（${version} → 次版號 +1）。`
  else advice = `只有修正：建議 pnpm release patch（${version} → 修訂號 +1）。`
  out({ systemMessage: `📦 CHANGELOG「未發布」有 ${nowEntries.length} 項（${summary}）。${advice}要發布時再跑，發布後 commit「發布 vX.Y.Z」並打 tag。` })
}
out({})
