// 工作區共用的 AI skill（同步給所有成員和自己的其他裝置）：清單放在 Workspace Doc 的 `skills`，
// 內容（SKILL.md 的正文和附帶的檔案）包成一個 blob，清單上只記 blob 的 ID。規格見 docs/ai-chat-spec.md §11。
//
// - 清單很小（名稱、說明、幾個數字），打開工作區就有；內容可能有幾百 KB，用到才下載。
// - blob 的 ID 是 64 個十六進位字元：清理沒人用的 blob 時要認得它（Rust 端 crates/core/src/gc.rs 的 `MAP_ROOTS` 有 `skills`）。
// - 每台裝置要不要用某個 skill（開關、暫停）是各自的設定，不在這裡。
import * as Y from 'yjs'

export const SKILLS_ROOT = 'skills'

export interface SharedSkill {
  /** 名稱整理成的 ID（小寫）；同名的再裝一次是更新。 */
  id: string
  name: string
  /** 什麼時候用。 */
  description: string
  /** 內容的 blob ID。 */
  blob: string
  /** 附帶幾個檔案（不含 SKILL.md）。 */
  files: number
  /** 安裝時略過了幾個檔案。 */
  skipped: number
  installed: number
}

export const skillsMap = (doc: Y.Doc) => doc.getMap(SKILLS_ROOT) as Y.Map<unknown>

const isBlobId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)
const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)

/** 工作區共用的 skill，照名稱排。缺名稱、說明或 blob 的（壞掉的、別的版本寫的）不列出。 */
export function readSharedSkills(doc: Y.Doc): SharedSkill[] {
  const out: SharedSkill[] = []
  skillsMap(doc).forEach((raw, id) => {
    const v = (raw instanceof Y.Map ? raw.toJSON() : raw) as Partial<Record<keyof SharedSkill, unknown>> | null
    if (!v || typeof v !== 'object') return
    const name = typeof v.name === 'string' ? v.name.trim() : ''
    const description = typeof v.description === 'string' ? v.description.trim() : ''
    if (!name || !description || !isBlobId(v.blob)) return
    out.push({ id, name, description, blob: v.blob, files: count(v.files), skipped: count(v.skipped), installed: count(v.installed) })
  })
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1))
}

/** 新增或整個換掉（一個 skill 是一個值：兩台裝置同時更新時整份以後寫的為準，不會混成一半一半）。 */
export function putSharedSkill(doc: Y.Doc, skill: SharedSkill) {
  if (!skill.id || !skill.name.trim() || !skill.description.trim()) throw new Error('skill 要有名稱和說明')
  if (!isBlobId(skill.blob)) throw new Error('skill 的內容還沒存好')
  const { id, ...rest } = skill
  skillsMap(doc).set(id, rest)
}

export function removeSharedSkill(doc: Y.Doc, id: string) {
  skillsMap(doc).delete(id)
}
