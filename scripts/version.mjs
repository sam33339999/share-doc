#!/usr/bin/env node
// 版本號工具（整個 repo 共用一個 SemVer 版本號，以根目錄 package.json 為準）。
//
//   node scripts/version.mjs check                    各處版本號一致、CHANGELOG 有目前版本的紀錄（CI 用）
//   node scripts/version.mjs release <patch|minor|major|x.y.z>
//                                                     把 CHANGELOG 的「未發布」變成新版本，更新所有版本號
//
// 發布之後要做的事（腳本會印出來）：檢查 diff、commit、打 tag、push。
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const CHANGELOG = join(root, 'CHANGELOG.md')
const CARGO = join(root, 'Cargo.toml')
const UNRELEASED = '## [未發布]'
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/

/** 所有要跟著版本號走的 package.json。 */
function packageFiles() {
  const out = [join(root, 'package.json'), join(root, 'crates', 'bindings-napi', 'package.json')]
  for (const dir of ['apps', 'packages']) {
    for (const name of readdirSync(join(root, dir))) {
      const p = join(root, dir, name, 'package.json')
      if (existsSync(p)) out.push(p)
    }
  }
  return out
}

const rel = (p) => p.slice(root.length + 1)
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))
const rootVersion = () => readJson(join(root, 'package.json')).version

function cargoVersion() {
  const m = /\[workspace\.package\][^[]*?\nversion = "([^"]+)"/.exec(readFileSync(CARGO, 'utf8'))
  return m?.[1]
}

/** CHANGELOG 裡「未發布」那一段的內容（到下一個版本標題為止）。 */
function unreleased(text) {
  const start = text.indexOf(UNRELEASED)
  if (start < 0) throw new Error(`CHANGELOG.md 少了「${UNRELEASED}」這一段`)
  const bodyStart = start + UNRELEASED.length
  const next = text.indexOf('\n## [', bodyStart)
  return { start, bodyStart, end: next < 0 ? text.length : next + 1, body: text.slice(bodyStart, next < 0 ? text.length : next) }
}

/** 「未發布」裡有沒有實際的項目（不算空行和 ### 分類標題）。 */
const hasEntries = (body) => body.split('\n').some((l) => /^\s*[-*]\s+\S/.test(l))

function check() {
  const want = rootVersion()
  const errors = []
  if (!want || !SEMVER.test(want)) errors.push(`根目錄 package.json 的 version 不是 x.y.z：${want}`)
  for (const p of packageFiles()) {
    const v = readJson(p).version
    if (v !== want) errors.push(`${rel(p)} 的 version 是 ${v}，應該是 ${want}`)
  }
  if (cargoVersion() !== want) errors.push(`Cargo.toml 的 [workspace.package] version 是 ${cargoVersion()}，應該是 ${want}`)
  const log = readFileSync(CHANGELOG, 'utf8')
  unreleased(log)
  if (!log.includes(`\n## [${want}] - `)) errors.push(`CHANGELOG.md 沒有 ${want} 的紀錄（## [${want}] - 日期）`)
  if (errors.length) {
    console.error(`版本號檢查失敗：\n- ${errors.join('\n- ')}`)
    process.exit(1)
  }
  console.log(`版本號一致：${want}`)
}

function next(current, level) {
  if (SEMVER.test(level)) return level
  const [, a, b, c] = SEMVER.exec(current).map(Number)
  if (level === 'major') return `${a + 1}.0.0`
  if (level === 'minor') return `${a}.${b + 1}.0`
  if (level === 'patch') return `${a}.${b}.${c + 1}`
  throw new Error(`不認得的版本層級：${level}（要是 patch、minor、major 或 x.y.z）`)
}

function newer(a, b) {
  const x = SEMVER.exec(a).slice(1).map(Number)
  const y = SEMVER.exec(b).slice(1).map(Number)
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]
  return false
}

function release(level) {
  if (!level) throw new Error('用法：node scripts/version.mjs release <patch|minor|major|x.y.z>')
  const current = rootVersion()
  const version = next(current, level)
  if (!newer(version, current)) throw new Error(`新版本 ${version} 必須大於目前的 ${current}`)

  // 1. CHANGELOG：「未發布」→ 新版本，上面留一段新的空「未發布」
  const log = readFileSync(CHANGELOG, 'utf8')
  const u = unreleased(log)
  if (!hasEntries(u.body)) throw new Error('CHANGELOG.md 的「未發布」是空的：先寫這一版的主要更新')
  const today = new Date().toLocaleDateString('sv-SE') // YYYY-MM-DD（本地時間）
  const body = u.body.replace(/^\s*\n/, '').replace(/\s*$/, '\n')
  writeFileSync(CHANGELOG, `${log.slice(0, u.start)}${UNRELEASED}\n\n## [${version}] - ${today}\n\n${body}\n${log.slice(u.end)}`)

  // 2. 所有 package.json 和 Cargo.toml
  for (const p of packageFiles()) {
    const text = readFileSync(p, 'utf8')
    writeFileSync(p, text.replace(/("version":\s*")[^"]*(")/, `$1${version}$2`))
  }
  writeFileSync(CARGO, readFileSync(CARGO, 'utf8').replace(/(\[workspace\.package\][^[]*?\nversion = ")[^"]+(")/, `$1${version}$2`))

  // 3. Cargo.lock 裡 workspace crate 的版本
  try {
    execFileSync('cargo', ['update', '--workspace', '--offline', '--quiet'], { cwd: root, stdio: 'inherit' })
  } catch {
    console.warn('⚠️ cargo update --workspace 失敗；下次 cargo build 時會自動更新 Cargo.lock')
  }

  check()
  console.log(`\n已更新成 ${version}。接下來：
  git diff                       # 檢查 CHANGELOG 和版本號
  git commit -am "發布 v${version}"
  git tag v${version}
  git push origin main --tags`)
}

try {
  const [cmd, arg] = process.argv.slice(2)
  if (cmd === 'check') check()
  else if (cmd === 'release') release(arg)
  else throw new Error('用法：node scripts/version.mjs check | release <patch|minor|major|x.y.z>')
} catch (e) {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
}
