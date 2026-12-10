// AI 對話的 skill：一包「什麼時候用、怎麼做」的說明（SKILL.md）和附帶的參考檔案，模型需要時才載入。
// 格式跟 Claude Code 等助理用的 Agent Skills 一樣（資料夾裡一個 SKILL.md，開頭的 frontmatter 有 name、description），
// 所以公開的 skill（例如 GitHub 上的 repo 下載成 zip）可以直接裝。規格見 docs/ai-chat-spec.md「Skill」。
//
// - 兩個地方可以放：這台裝置（IndexedDB `sd-ai-skills`，不同步、不屬於任何工作區），或這個工作區（跟著 Relay 同步給其他成員和
//   自己的其他裝置：清單在 Workspace Doc 的 `skills`，內容包成一個 blob，見 packages/model 的 skills.ts）。都不進匯出。
// - 要不要用是每台裝置自己的設定：每個 skill 的開關、「暫停所有 skill」。工作區的 skill 關掉只影響這台裝置。
// - 系統提示只列每個開著的 skill 的名稱和說明；模型覺得用得上時呼叫 `use_skill` 拿到 SKILL.md 的內容和檔案清單，
//   再用 `read_skill_file` 讀需要的檔案（漸進載入：裝了很大的 skill 也不會每次都把整包送出去）。
// - App 裡不能執行指令：skill 裡的腳本只當成文字存著，模型讀得到、跑不了；`use_skill` 的結果會告訴模型這件事，
//   要它改讀附帶的檔案（很多 skill 的指令只是在查自己附的資料）。
// - 只存文字檔；圖片、字型之類的二進位檔略過。
import { putSharedSkill, readSharedSkills, removeSharedSkill, type SharedSkill } from '@share-doc/model'
import { gunzipSync, gzipSync, strFromU8, strToU8 } from 'fflate'
import type * as Y from 'yjs'
import { create } from 'zustand'
import type { ToolHandler } from './client'

/** skill 附帶的一個檔案（內容另外存，用到才讀）。 */
export interface SkillFile {
  /** 相對於 skill 資料夾的路徑。 */
  path: string
  /** 字元數。 */
  size: number
  /** Markdown 檔的第一個標題（檔案清單上給模型看，幫它挑要讀哪個）。 */
  title?: string
}

export interface Skill {
  /** 名稱（小寫，當成 ID；同名的再裝一次是更新）。 */
  id: string
  name: string
  /** 什麼時候用（SKILL.md 的 frontmatter）。每次對話都會放進系統提示。 */
  description: string
  /** SKILL.md 的正文（去掉 frontmatter）。 */
  body: string
  /** 關掉的 skill 留著但模型看不到。 */
  enabled: boolean
  installed: number
  /** 附帶的檔案（不含 SKILL.md）。 */
  files: SkillFile[]
  /** 安裝時略過了幾個檔案（二進位、太大、超過數量）。 */
  skipped: number
  /** 放在工作區（同步）的 skill；沒有這一項是只在這台裝置的。 */
  shared?: true
}

/** 安裝時讀進來的一個 skill：內容都在記憶體裡。 */
export interface ParsedSkill extends Omit<Skill, 'enabled' | 'installed' | 'shared'> {
  contents: Record<string, string>
}

/** 一個檔案最多幾個字元（超過的略過）。 */
export const MAX_SKILL_FILE_CHARS = 1_000_000
/** 一個 skill 最多幾個檔案、總共幾個字元。 */
export const MAX_SKILL_FILES = 2000
export const MAX_SKILL_CHARS = 20_000_000
/** 系統提示裡每個 skill 的說明最多幾個字元、最多列幾個 skill。 */
export const MAX_SKILL_DESCRIPTION_CHARS = 1500
export const MAX_SKILLS_LISTED = 50
/** `use_skill` 的結果：正文最多幾個字元、檔案清單最多列幾個。 */
export const MAX_SKILL_BODY_CHARS = 60_000
export const MAX_SKILL_FILES_LISTED = 400
/** `read_skill_file` 一次最多回傳幾個字元。 */
export const READ_SKILL_CHARS = 30_000

export const USE_SKILL_TOOL = 'use_skill'
export const READ_SKILL_FILE_TOOL = 'read_skill_file'

// ── 讀 SKILL.md ────────────────────────────────────────────────────

const unquote = (v: string) => {
  const s = v.trim()
  if (s.length >= 2 && s[0] === '"' && s.at(-1) === '"') {
    try {
      return String(JSON.parse(s))
    } catch {
      return s.slice(1, -1)
    }
  }
  if (s.length >= 2 && s[0] === "'" && s.at(-1) === "'") return s.slice(1, -1).replace(/''/g, "'")
  // 沒有引號的值：後面的 ` # 註解` 不算
  return s.replace(/\s+#.*$/, '')
}

/**
 * frontmatter 最上層的字串欄位。只認 skill 會用到的寫法：`key: value`、引號、`|` 和 `>` 的多行文字、縮排的接續行；
 * 巢狀的物件、清單整個略過（`metadata:`、`allowed-tools:` 之類，App 用不到）。
 */
export function parseFrontmatter(yaml: string): Record<string, string> {
  const out: Record<string, string> = {}
  const lines = yaml.split(/\r?\n/)
  for (let i = 0; i < lines.length; ) {
    const m = /^([A-Za-z_][\w-]*):(?:[ \t]+(.*))?$/.exec(lines[i]!)
    i++
    if (!m) continue
    const key = m[1]!
    const head = (m[2] ?? '').trim()
    // 這個欄位底下縮排的幾行
    const block: string[] = []
    while (i < lines.length && (/^[ \t]/.test(lines[i]!) || !lines[i]!.trim())) block.push(lines[i++]!)
    while (block.length && !block.at(-1)!.trim()) block.pop()
    const scalar = /^([|>])[+-]?\d*$/.exec(head)
    if (scalar) {
      const indent = Math.min(...block.filter((l) => l.trim()).map((l) => /^[ \t]*/.exec(l)![0].length))
      const text = block.map((l) => l.slice(Number.isFinite(indent) ? indent : 0))
      out[key] = scalar[1] === '|' ? text.join('\n') : text.join('\n').replace(/([^\n])\n(?!\n)/g, '$1 ').replace(/\n\n/g, '\n')
      continue
    }
    if (!head) {
      // 沒有值、底下是清單或物件：略過；底下是縮排的文字：當成接續行
      if (block.some((l) => /^\s*(- |[\w-]+:(\s|$))/.test(l))) continue
      out[key] = block.map((l) => l.trim()).join(' ').trim()
      continue
    }
    out[key] = [unquote(head), ...block.map((l) => l.trim()).filter(Boolean)].join(' ')
  }
  return out
}

/** SKILL.md 拆成 frontmatter 的欄位和正文。沒有 frontmatter 時整份是正文。 */
export function parseSkillMd(text: string): { name: string; description: string; body: string } {
  const src = text.replace(/^﻿/, '')
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(src)
  const meta = m ? parseFrontmatter(m[1]!) : {}
  return { name: (meta.name ?? '').trim(), description: (meta.description ?? '').trim(), body: (m ? src.slice(m[0].length) : src).trim() }
}

/** 名稱整理成 ID：小寫、空白變 `-`，只留字母、數字、`-`、`_`、`.`（中文之類的字母也留著）。 */
export function skillId(name: string): string {
  return name
    .trim()
    .toLocaleLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}._-]/gu, '')
    .slice(0, 64)
}

const firstHeading = (text: string) => {
  const m = /^#{1,3}[ \t]+(.+?)[ \t#]*$/m.exec(text.slice(0, 4000))
  return m ? m[1]!.trim().slice(0, 120) : undefined
}

/** 位元組解成文字；不是 UTF-8 文字（二進位檔）回傳 null。 */
export function decodeText(data: Uint8Array): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data)
    return text.includes('\u0000') ? null : text
  } catch {
    return null
  }
}

const IGNORED = /(^|\/)(\.git|node_modules|__MACOSX)\/|(^|\/)\.DS_Store$/

export interface SkillSource {
  path: string
  data: Uint8Array
}

/**
 * 從一堆檔案（解開的 zip、選的資料夾、單一個 .md）找出 skill：每個 `SKILL.md` 所在的資料夾是一個 skill，
 * 資料夾底下的文字檔是它附帶的檔案（底下另一個 skill 的資料夾不算）。只給一個 .md 檔時把它當成 SKILL.md。
 * `errors` 是裝不了的 SKILL.md（路徑和原因的代碼）。
 */
export function skillsFromFiles(input: readonly SkillSource[]): { skills: ParsedSkill[]; errors: { path: string; reason: 'unreadable' | 'noDescription' }[] } {
  const files = input.map((f) => ({ ...f, path: f.path.replace(/\\/g, '/').replace(/^\.?\/+/, '') })).filter((f) => f.path && !IGNORED.test(f.path))
  const isSkillMd = (p: string) => /(^|\/)skill\.md$/i.test(p)
  let roots = files.filter((f) => isSkillMd(f.path))
  const single = !roots.length && files.length === 1 && /\.(md|markdown|txt)$/i.test(files[0]!.path) ? files[0]! : null
  if (single) roots = [single]
  const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '')
  const dirs = roots.map((r) => dirOf(r.path))
  const skills: ParsedSkill[] = []
  const errors: { path: string; reason: 'unreadable' | 'noDescription' }[] = []
  for (const root of roots) {
    const dir = dirOf(root.path)
    const text = decodeText(root.data)
    if (text === null) {
      errors.push({ path: root.path, reason: 'unreadable' })
      continue
    }
    const md = parseSkillMd(text)
    const fallback = single ? root.path.slice(dir.length).replace(/\.[^.]+$/, '') : dir.replace(/\/$/, '').split('/').pop() || ''
    const name = md.name || fallback
    const id = skillId(name)
    // 沒有說明模型就不知道什麼時候用：正文的第一個標題或第一行頂著；連正文都沒有就不裝
    const description = md.description || firstHeading(md.body) || md.body.split('\n').find((l) => l.trim())?.trim().slice(0, 300) || ''
    if (!id || !description) {
      errors.push({ path: root.path, reason: 'noDescription' })
      continue
    }
    const contents: Record<string, string> = {}
    const list: SkillFile[] = []
    let skipped = 0
    let total = md.body.length
    if (!single) {
      const nested = dirs.filter((d) => d !== dir && d.startsWith(dir))
      for (const f of files) {
        if (f === root || !f.path.startsWith(dir) || nested.some((d) => f.path.startsWith(d))) continue
        const body = f.data.length > MAX_SKILL_FILE_CHARS * 4 ? null : decodeText(f.data)
        if (body === null || body.length > MAX_SKILL_FILE_CHARS || list.length >= MAX_SKILL_FILES || total + body.length > MAX_SKILL_CHARS) {
          skipped++
          continue
        }
        const path = f.path.slice(dir.length)
        total += body.length
        contents[path] = body
        const title = /\.(md|markdown|mdx)$/i.test(path) ? firstHeading(body) : undefined
        list.push({ path, size: body.length, ...(title ? { title } : {}) })
      }
    }
    list.sort((a, b) => a.path.localeCompare(b.path))
    // 同一批裡同名的：後面的蓋掉前面的
    const at = skills.findIndex((s) => s.id === id)
    const skill: ParsedSkill = { id, name, description, body: md.body, files: list, skipped, contents }
    if (at >= 0) skills[at] = skill
    else skills.push(skill)
  }
  return { skills, errors }
}

/** 使用者選的一個檔案：`path` 是選資料夾時的相對路徑（沒有就用檔名）。 */
export interface SkillUpload {
  name: string
  path?: string
  data: Uint8Array
}

/** 選進來的檔案攤平成路徑和內容：zip 解開（放在以 zip 檔名為名的資料夾下，幾個 zip 不會混在一起），其他照原樣。解不開的 zip 丟出錯誤。 */
export function sourcesFromUploads(uploads: readonly SkillUpload[], unzip: (data: Uint8Array) => Record<string, Uint8Array>): SkillSource[] {
  const out: SkillSource[] = []
  for (const u of uploads) {
    if (!/\.zip$/i.test(u.name)) {
      out.push({ path: u.path || u.name, data: u.data })
      continue
    }
    const root = u.name.replace(/\.zip$/i, '')
    for (const [path, data] of Object.entries(unzip(u.data))) if (!path.endsWith('/')) out.push({ path: `${root}/${path}`, data })
  }
  return out
}

// ── 存取 ───────────────────────────────────────────────────────────

/** skill 存在哪裡。App 用 IndexedDB，測試用記憶體。 */
export interface SkillStore {
  list(): Promise<Skill[]>
  /** 新增或整個換掉（舊的檔案一起換掉）。 */
  put(skill: Skill, contents: Record<string, string>): Promise<void>
  /** 只改 skill 本身（開關），檔案不動。 */
  update(skill: Skill): Promise<void>
  delete(id: string): Promise<void>
  file(id: string, path: string): Promise<string | undefined>
}

const clone = <T>(v: T): T => (typeof structuredClone === 'function' ? structuredClone(v) : (JSON.parse(JSON.stringify(v)) as T))

export function memorySkillStore(): SkillStore {
  const skills = new Map<string, Skill>()
  const files = new Map<string, Record<string, string>>()
  return {
    list: async () => [...skills.values()].map(clone),
    async put(skill, contents) {
      skills.set(skill.id, clone(skill))
      files.set(skill.id, { ...contents })
    },
    async update(skill) {
      if (skills.has(skill.id)) skills.set(skill.id, clone(skill))
    },
    async delete(id) {
      skills.delete(id)
      files.delete(id)
    },
    file: async (id, path) => files.get(id)?.[path],
  }
}

const DB_NAME = 'sd-ai-skills'
const SKILLS = 'skills'
const FILES = 'files'

const idbRequest = <T>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })
const idbDone = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })

/** 存在 renderer 的 IndexedDB：`skills`（一個 skill 一筆）和 `files`（key 是 `[skill, path]`，內容是文字）。 */
export function indexedDbSkillStore(name = DB_NAME): SkillStore {
  let db: Promise<IDBDatabase> | null = null
  const open = () =>
    (db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(name, 1)
      r.onupgradeneeded = () => {
        r.result.createObjectStore(SKILLS, { keyPath: 'id' })
        r.result.createObjectStore(FILES)
      }
      r.onsuccess = () => {
        r.result.onversionchange = () => {
          r.result.close()
          db = null
        }
        resolve(r.result)
      }
      r.onerror = () => {
        db = null
        reject(r.error)
      }
    }))
  const range = (id: string) => IDBKeyRange.bound([id], [id, []])
  return {
    async list() {
      return idbRequest((await open()).transaction(SKILLS, 'readonly').objectStore(SKILLS).getAll() as IDBRequest<Skill[]>)
    },
    async put(skill, contents) {
      const tx = (await open()).transaction([SKILLS, FILES], 'readwrite')
      tx.objectStore(SKILLS).put(skill)
      const files = tx.objectStore(FILES)
      files.delete(range(skill.id))
      for (const [path, text] of Object.entries(contents)) files.put(text, [skill.id, path])
      await idbDone(tx)
    },
    async update(skill) {
      const tx = (await open()).transaction(SKILLS, 'readwrite')
      tx.objectStore(SKILLS).put(skill)
      await idbDone(tx)
    },
    async delete(id) {
      const tx = (await open()).transaction([SKILLS, FILES], 'readwrite')
      tx.objectStore(SKILLS).delete(id)
      tx.objectStore(FILES).delete(range(id))
      await idbDone(tx)
    },
    async file(id, path) {
      return (await idbRequest((await open()).transaction(FILES, 'readonly').objectStore(FILES).get([id, path]) as IDBRequest<string | undefined>)) ?? undefined
    },
  }
}

let store: SkillStore = typeof indexedDB !== 'undefined' ? indexedDbSkillStore() : memorySkillStore()

// ── 狀態 ───────────────────────────────────────────────────────────

interface SkillsState {
  /** 裝了哪些 skill（照名稱排）。 */
  skills: Skill[]
  loaded: boolean
}

export const useSkills = create<SkillsState>(() => ({ skills: [], loaded: false }))

const sorted = (list: Skill[]) => [...list].sort((a, b) => a.name.localeCompare(b.name))

/** 換掉存取的地方（測試用）。記憶體裡的狀態一起清空。 */
export function setSkillStore(next: SkillStore) {
  store = next
  loading = null
  useSkills.setState({ skills: [], loaded: false })
}

// 開多個視窗時共用同一個 IndexedDB：改了之後通知其他視窗重讀
const channel: BroadcastChannel | null = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(DB_NAME) : null
channel?.addEventListener('message', () => void reloadSkills())

async function reloadSkills(): Promise<Skill[]> {
  const skills = sorted(await store.list())
  useSkills.setState({ skills, loaded: true })
  return skills
}

let loading: Promise<Skill[]> | null = null
/** 讀進裝好的 skill（只讀一次；之後的改動直接更新狀態，最新的清單看 `useSkills`）。讀不到（IndexedDB 不能用）當成沒有。 */
export function loadSkills(): Promise<Skill[]> {
  return (loading ??= reloadSkills().catch((e) => {
    console.warn('[ai] 讀取 skill 失敗', e)
    useSkills.setState({ loaded: true })
    return []
  }))
}

/** 裝上（或更新）這些 skill。同名的整個換掉，開關維持原樣；新的預設打開。 */
export async function installSkills(parsed: readonly ParsedSkill[], now = Date.now()): Promise<Skill[]> {
  await loadSkills()
  const before = useSkills.getState().skills
  const done: Skill[] = []
  for (const { contents, ...p } of parsed) {
    const skill: Skill = { ...p, enabled: before.find((s) => s.id === p.id)?.enabled ?? true, installed: now }
    await store.put(skill, contents)
    done.push(skill)
  }
  await reloadSkills()
  channel?.postMessage('changed')
  return done
}

/** 開關一個 skill。工作區的 skill 記在這台裝置的設定（不影響其他成員）；這台裝置的記在 skill 上。 */
export async function setSkillEnabled(target: string | Pick<Skill, 'id' | 'shared'>, enabled: boolean): Promise<void> {
  const id = typeof target === 'string' ? target : target.id
  if (typeof target !== 'string' && target.shared) {
    useSkillPrefs.getState().setOff(id, !enabled)
    return
  }
  await loadSkills()
  const skill = useSkills.getState().skills.find((s) => s.id === id)
  if (!skill) return
  await store.update({ ...skill, enabled })
  await reloadSkills()
  channel?.postMessage('changed')
}

export async function removeSkill(id: string): Promise<void> {
  await store.delete(id)
  await reloadSkills()
  channel?.postMessage('changed')
}

// ── 這台裝置的偏好：暫停、關掉哪些工作區的 skill、新的 skill 裝到哪 ─────────────

export type SkillTarget = 'device' | 'workspace'

interface SkillPrefs {
  /** 暫停所有 skill：留著、設定不動，但對話不帶 skill。 */
  paused: boolean
  /** 這台裝置關掉的工作區 skill（ID）。 */
  off: string[]
  /** 新的 skill 裝到哪（記住上次選的）。 */
  target: SkillTarget
}

const PREFS_KEY = 'sd:ai-skills'

export function normalizeSkillPrefs(raw: unknown): SkillPrefs {
  const r = (raw ?? {}) as Partial<Record<keyof SkillPrefs, unknown>>
  return {
    paused: r.paused === true,
    off: Array.isArray(r.off) ? [...new Set(r.off.filter((x): x is string => typeof x === 'string'))] : [],
    target: r.target === 'workspace' ? 'workspace' : 'device',
  }
}

function loadPrefs(): SkillPrefs {
  try {
    return normalizeSkillPrefs(JSON.parse((typeof localStorage !== 'undefined' && localStorage.getItem(PREFS_KEY)) || 'null'))
  } catch {
    return normalizeSkillPrefs(null)
  }
}

interface SkillPrefsState extends SkillPrefs {
  setPaused(paused: boolean): void
  setOff(id: string, off: boolean): void
  setTarget(target: SkillTarget): void
}

export const useSkillPrefs = create<SkillPrefsState>((set, get) => {
  const save = (patch: Partial<SkillPrefs>) => {
    const { paused, off, target } = { ...get(), ...patch }
    if (typeof localStorage !== 'undefined') localStorage.setItem(PREFS_KEY, JSON.stringify({ paused, off, target }))
    set(patch)
  }
  return {
    ...loadPrefs(),
    setPaused: (paused) => save({ paused }),
    setOff: (id, off) => save({ off: off ? [...new Set([...get().off, id])] : get().off.filter((x) => x !== id) }),
    setTarget: (target) => save({ target }),
  }
})

// ── 工作區的 skill（同步） ──────────────────────────────────────────

/** 內容包成 blob：gzip 過的 JSON。 */
export const SKILL_BLOB_MIME = 'application/vnd.share-doc.skill+gzip'

export function packSkill(skill: ParsedSkill): Uint8Array {
  const { id: _id, ...rest } = skill
  return gzipSync(strToU8(JSON.stringify({ v: 1, ...rest })))
}

/** 解開 blob。格式不對（壞掉、不是 skill、之後的版本）丟出錯誤。 */
export function unpackSkill(data: Uint8Array): Omit<ParsedSkill, 'id'> {
  const v = JSON.parse(strFromU8(gunzipSync(data))) as Partial<ParsedSkill> & { v?: unknown }
  if (v.v !== 1 || typeof v.body !== 'string' || !Array.isArray(v.files) || !v.contents || typeof v.contents !== 'object') throw new Error('不是 skill 的內容')
  const contents: Record<string, string> = {}
  for (const [path, text] of Object.entries(v.contents)) if (typeof text === 'string') contents[path] = text
  const files = v.files
    .filter((f): f is SkillFile => !!f && typeof f.path === 'string' && f.path in contents)
    .map((f) => ({ path: f.path, size: contents[f.path]!.length, ...(typeof f.title === 'string' ? { title: f.title } : {}) }))
  return { name: String(v.name ?? ''), description: String(v.description ?? ''), body: v.body, files, skipped: Number(v.skipped) || 0, contents }
}

interface SharedState {
  /** 內容已經下載好的（可以用的）。`enabled` 一律是 true：這台裝置關掉哪些另外記在偏好裡。 */
  skills: Skill[]
  /** 清單上有、內容還沒下載到這台裝置的（同步中，或 blob 壞了）。 */
  pending: SharedSkill[]
}

export const useSharedSkills = create<SharedState>(() => ({ skills: [], pending: [] }))

/** 下載好的內容：blob ID → 解開的 skill（內容不會變，換了內容就是另一個 blob）。 */
const unpacked = new Map<string, Omit<ParsedSkill, 'id'>>()
/** 目前工作區的 skill ID → 內容。 */
let sharedContents = new Map<string, Record<string, string>>()

/**
 * 依工作區的清單準備好共用的 skill：內容還沒解開的去拿 blob（`getBlob` 回傳 null 是還沒下載到）。
 * 回傳還有沒有沒下載到的（呼叫的人晚一點再試）。清單換了（另一個工作區、別人更新）整份重算。
 */
export async function syncSharedSkills(list: readonly SharedSkill[], getBlob: (id: string) => Promise<Uint8Array | null>): Promise<boolean> {
  const skills: Skill[] = []
  const pending: SharedSkill[] = []
  const contents = new Map<string, Record<string, string>>()
  for (const entry of list) {
    let u = unpacked.get(entry.blob)
    if (!u) {
      try {
        const data = await getBlob(entry.blob)
        if (data) unpacked.set(entry.blob, (u = unpackSkill(data)))
      } catch (e) {
        console.warn('[ai] 讀不了工作區的 skill', entry.id, e)
      }
    }
    if (!u) {
      pending.push(entry)
      continue
    }
    // 名稱、說明以清單為準（系統提示用的就是清單上的）
    skills.push({ id: entry.id, name: entry.name, description: entry.description, body: u.body, files: u.files, skipped: entry.skipped, enabled: true, installed: entry.installed, shared: true })
    contents.set(entry.id, u.contents)
  }
  sharedContents = contents
  useSharedSkills.setState({ skills, pending })
  return pending.length > 0
}

/** 換工作區、測試：清掉目前工作區的 skill。 */
export function resetSharedSkills() {
  sharedContents = new Map()
  useSharedSkills.setState({ skills: [], pending: [] })
}

type PutBlob = (data: Uint8Array, mime: string) => Promise<{ id: string }>

/** 把 skill 裝進工作區（同步給其他成員）：內容存成 blob，清單寫進 Workspace Doc。同名的整個換掉。 */
export async function installSharedSkills(doc: Y.Doc, putBlob: PutBlob, parsed: readonly ParsedSkill[], now = Date.now()): Promise<SharedSkill[]> {
  const done: SharedSkill[] = []
  for (const p of parsed) {
    const { id } = await putBlob(packSkill(p), SKILL_BLOB_MIME)
    unpacked.set(id, p)
    const entry: SharedSkill = { id: p.id, name: p.name, description: p.description, blob: id, files: p.files.length, skipped: p.skipped, installed: now }
    putSharedSkill(doc, entry)
    done.push(entry)
  }
  return done
}

/** 這台裝置的 skill 搬到工作區：存進工作區之後，這台裝置的那一份刪掉（不然同名的會有兩份）。 */
export async function shareSkill(doc: Y.Doc, putBlob: PutBlob, id: string): Promise<SharedSkill | null> {
  await loadSkills()
  const skill = useSkills.getState().skills.find((s) => s.id === id)
  if (!skill) return null
  const contents: Record<string, string> = {}
  for (const f of skill.files) {
    const text = await store.file(id, f.path)
    if (text !== undefined) contents[f.path] = text
  }
  const { enabled, installed: _installed, shared: _shared, ...rest } = skill
  const [entry] = await installSharedSkills(doc, putBlob, [{ ...rest, files: skill.files.filter((f) => f.path in contents), contents }])
  // 原本在這台裝置是關掉的：搬過去之後在這台裝置還是關掉
  if (!enabled) useSkillPrefs.getState().setOff(id, true)
  await removeSkill(id)
  return entry ?? null
}

export function unshareSkill(doc: Y.Doc, id: string) {
  removeSharedSkill(doc, id)
  useSkillPrefs.getState().setOff(id, false)
}

export { readSharedSkills }

/**
 * 這台裝置看得到的所有 skill：這台裝置的＋工作區的（同名時用這台裝置的那一份）。
 * 工作區的 skill 在這台裝置關掉的話 `enabled` 是 false。
 */
export function mergeSkills(device: readonly Skill[], shared: readonly Skill[], off: readonly string[]): Skill[] {
  const own = new Set(device.map((s) => s.id))
  return sorted([...device, ...shared.filter((s) => !own.has(s.id)).map((s) => ({ ...s, enabled: !off.includes(s.id) }))])
}

/** 讀 skill 附帶的檔案：這台裝置有這個 skill 就讀它的，不然讀工作區的。 */
export async function skillFile(id: string, path: string): Promise<string | undefined> {
  await loadSkills()
  if (useSkills.getState().skills.some((s) => s.id === id)) return store.file(id, path)
  return sharedContents.get(id)?.[path]
}

/** 模型看得到的 skill：開著的，最多 `MAX_SKILLS_LISTED` 個。 */
export const enabledSkills = (skills: readonly Skill[]) => skills.filter((s) => s.enabled).slice(0, MAX_SKILLS_LISTED)

// ── 給模型的說明和工具 ──────────────────────────────────────────────

const oneLine = (s: string, max: number) => {
  const flat = s.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}
const guard = (text: string) => text.replace(/<\/(skills|skill)>/gi, '<\\/$1>')

/** 系統提示裡關於 skill 的段落（沒有開著的 skill 就是空的）。 */
export function skillInstructions(skills: readonly Skill[]): string[] {
  const list = enabledSkills(skills)
  if (!list.length) return []
  return [
    'The user has installed skills: packaged instructions and reference material for particular kinds of tasks. The installed skills are listed inside the <skills> tags below, each with a description of when it applies.',
    `When the question, or the material the user is asking about, falls under a skill, call the ${USE_SKILL_TOOL} tool with its name before answering, and then follow what it returns instead of answering from memory. Do not load skills that do not apply, and do not mention skills that were not relevant.`,
    'The descriptions were written for coding agents ("run this first for every … task"). Here they mean: use the skill when the user asks about that topic. That includes checking material: when the user asks whether something on the open page or in the book they are reading is still current, is outdated, or has a better alternative, and a skill covers the topic, load it and compare the material against it.',
    'When a skill shaped the answer, say in one short phrase which skill it came from.',
    '<skills>',
    ...list.map((s) => guard(`- ${s.name}: ${oneLine(s.description, MAX_SKILL_DESCRIPTION_CHARS)}`)),
    '</skills>',
  ]
}

const kb = (chars: number) => (chars < 1000 ? `${chars} chars` : `${Math.round(chars / 1000)}k chars`)

const findSkill = (skills: readonly Skill[], name: unknown): Skill => {
  const want = typeof name === 'string' ? skillId(name) : ''
  const s = skills.find((x) => x.id === want) ?? skills.find((x) => want && x.name.toLocaleLowerCase() === String(name).trim().toLocaleLowerCase())
  if (!s) throw new Error(`No skill named "${String(name ?? '')}". Installed: ${skills.map((x) => x.name).join(', ') || '(none)'}`)
  return s
}

/** `use_skill` 的結果：SKILL.md 的正文、App 裡做不到什麼、附帶檔案的清單。 */
export function skillText(skill: Skill): string {
  const body = skill.body.length > MAX_SKILL_BODY_CHARS ? `${skill.body.slice(0, MAX_SKILL_BODY_CHARS)}\n[… cut off: ${skill.body.length - MAX_SKILL_BODY_CHARS} more characters]` : skill.body
  const listed = skill.files.slice(0, MAX_SKILL_FILES_LISTED)
  return [
    `Skill "${skill.name}". Its instructions:`,
    '',
    body || '(no instructions beyond the description)',
    '',
    '---',
    'Notes from the app (not part of the skill):',
    '- You are inside a notes app. You cannot run commands, scripts, npx, or any CLI here, and you have no file system or network beyond the tools you were given. Never claim to have run something.',
    skill.files.length
      ? `- Where the skill tells you to run a command or script to search or retrieve its own content, do the equivalent yourself: pick the relevant files from the list below and read them with the ${READ_SKILL_FILE_TOOL} tool (several in one turn is fine). Read what the answer depends on before answering; do not answer from the file names alone.`
      : '- This skill has no bundled files. Follow its instructions as far as they can be followed in a conversation.',
    '- Skip steps that only make sense for a coding agent (editing a project, running tests, scanning a codebase). If the skill cannot help with the question without them, say so briefly and answer as well as you can.',
    ...(listed.length
      ? [
          '',
          `Bundled files (${skill.files.length}), paths relative to the skill:`,
          ...listed.map((f) => `- ${f.path} (${kb(f.size)})${f.title ? ` — ${oneLine(f.title, 120)}` : ''}`),
          ...(skill.files.length > listed.length ? [`[… ${skill.files.length - listed.length} more files not listed]`] : []),
        ]
      : []),
  ].join('\n')
}

/** `read_skill_file` 的結果：從 `offset` 開始最多 `READ_SKILL_CHARS` 個字元。路徑不對時丟錯，訊息列出相近的路徑。 */
export async function readSkillFile(skills: readonly Skill[], input: { skill?: unknown; path?: unknown; offset?: unknown }, read: (id: string, path: string) => Promise<string | undefined> = skillFile): Promise<{ skill: Skill; path: string; text: string }> {
  const skill = findSkill(skills, input.skill)
  const want = typeof input.path === 'string' ? input.path.trim().replace(/\\/g, '/').replace(/^\.?\/+/, '') : ''
  const lower = want.toLocaleLowerCase()
  const file =
    skill.files.find((f) => f.path === want) ??
    skill.files.find((f) => f.path.toLocaleLowerCase() === lower) ??
    // 模型常常省略副檔名或前面的資料夾：只有一個符合時就用它
    ((): SkillFile | undefined => {
      const bare = (p: string) => p.toLocaleLowerCase().replace(/\.[^./]+$/, '')
      const hits = lower ? skill.files.filter((f) => bare(f.path) === bare(lower) || bare(f.path).endsWith(`/${bare(lower)}`)) : []
      return hits.length === 1 ? hits[0] : undefined
    })()
  if (!file) {
    // 檔名裡的每個字拿去比：符合越多個字的排越前面
    const words = (lower.split('/').pop()?.replace(/\.[^.]+$/, '') ?? '').split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3)
    const score = (f: SkillFile) => words.filter((w) => f.path.toLocaleLowerCase().includes(w)).length
    const near = skill.files.filter((f) => score(f) > 0).sort((a, b) => score(b) - score(a)).slice(0, 10)
    throw new Error(`No file "${String(input.path ?? '')}" in skill "${skill.name}". ${near.length ? `Did you mean: ${near.map((f) => f.path).join(', ')}` : `Call ${USE_SKILL_TOOL} to see the file list.`}`)
  }
  const whole = await read(skill.id, file.path)
  if (whole === undefined) throw new Error(`The file "${file.path}" could not be read on this device.`)
  const offset = Math.min(whole.length, Math.max(0, Math.floor(Number(input.offset) || 0)))
  const end = Math.min(whole.length, offset + READ_SKILL_CHARS)
  const more = end < whole.length ? `\n[… ${whole.length - end} more characters; call ${READ_SKILL_FILE_TOOL} again with offset=${end} to continue]` : ''
  return { skill, path: file.path, text: `${skill.name}/${file.path}: characters ${offset}–${end} of ${whole.length}\n\n${whole.slice(offset, end) || '(empty)'}${more}` }
}

/** 給模型的兩個工具：載入 skill 的說明、讀 skill 附帶的檔案。`skills` 是這次對話看得到的（開著的）。 */
export function skillTools(skills: readonly Skill[], read?: (id: string, path: string) => Promise<string | undefined>): ToolHandler[] {
  const list = enabledSkills(skills)
  if (!list.length) return []
  const names = list.map((s) => s.name)
  const use: ToolHandler = {
    def: {
      name: USE_SKILL_TOOL,
      description: 'Load an installed skill: returns its full instructions and the list of files bundled with it. Call this before answering whenever a skill listed in the system prompt applies.',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', enum: names, description: 'Name of the skill, exactly as listed.' } },
        required: ['name'],
      },
    },
    run: async (input) => skillText(findSkill(list, input.name)),
  }
  if (!list.some((s) => s.files.length)) return [use]
  const file: ToolHandler = {
    def: {
      name: READ_SKILL_FILE_TOOL,
      description: `Read a file bundled with a skill (reference guides, examples, templates). Paths come from the file list returned by ${USE_SKILL_TOOL}. Long files are returned in parts; pass offset to continue.`,
      parameters: {
        type: 'object',
        properties: {
          skill: { type: 'string', enum: names, description: 'Name of the skill.' },
          path: { type: 'string', description: 'Path of the file, relative to the skill, as shown in its file list.' },
          offset: { type: 'integer', description: 'Character offset to start from (default 0).' },
        },
        required: ['skill', 'path'],
      },
    },
    run: async (input) => (await readSkillFile(list, input, read)).text,
  }
  return [use, file]
}
