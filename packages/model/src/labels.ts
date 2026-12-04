// 標籤：整個工作區共用的清單放在 Workspace Doc 的 `labels`（跟 `people` 同一種做法），
// 筆記貼了哪些標籤放在檔案樹的節點上（`nodes.<id>`），不用打開筆記本身的文件就讀得到（側欄、分類都用得到）。
// 規格見 docs/settings-and-ai-spec.md §3；Rust 端讀取在 crates/core/src/labels.rs（匯出、匯入）。
//
// 節點上的欄位（直接放在節點的 Y.Map，用前綴區分；不用巢狀的 Y.Map：兩個人同時第一次貼標籤時，
// 各自建立的巢狀 Y.Map 只會留下一個，另一邊貼的就不見了）：
// - `label:<labelId>`：`'user' | 'auto'`，貼著的標籤和來源（手動／自動分類貼的）
// - `suggest:<labelId>`：信心值，自動分類的建議（信心低於門檻），等使用者接受或關掉
// - `dismiss:<labelId>`：`true`，使用者拿掉或關掉過的標籤，自動分類不會再貼回來
// - `classified: { hash, model, rev, at }`：上次自動分類的紀錄（正文雜湊、模型版本、標籤清單版本、時間），一樣就不再送
import * as Y from 'yjs'
import { OPTION_COLORS } from './database'
import { newId } from './ids'
import { nodesMap } from './tree'

export interface Label {
  id: string
  name: string
  /** 什麼樣的筆記屬於這個標籤（自動分類時當成選項說明）。 */
  description: string
  color: string
  order: string
  /** 參不參加自動分類（預設參加）。 */
  auto: boolean
}

export type LabelSource = 'user' | 'auto'

export interface NodeLabels {
  labels: Map<string, LabelSource>
  suggested: Map<string, number>
  dismissed: Set<string>
  classified: ClassifiedMark | null
}

export interface ClassifiedMark {
  /** 正文（含標題）的雜湊：沒變就不再送。 */
  hash: string
  /** 用哪個模型版本分的。 */
  model: string
  /** 標籤清單的版本（labelsRevision）。 */
  rev: string
  at: number
}

export const labelsMap = (doc: Y.Doc) => doc.getMap('labels') as Y.Map<Y.Map<unknown>>

/** 依順序（再依名稱）排序；名稱是空的不列出。 */
export function readLabels(doc: Y.Doc): Label[] {
  const out: Label[] = []
  labelsMap(doc).forEach((m, id) => {
    if (!(m instanceof Y.Map)) return
    const name = String(m.get('name') ?? '')
    if (!name.trim()) return
    out.push({
      id,
      name,
      description: String(m.get('description') ?? ''),
      color: String(m.get('color') ?? ''),
      order: String(m.get('order') ?? ''),
      auto: m.get('auto') !== false,
    })
  })
  return out.sort((a, b) => (a.order !== b.order ? (a.order < b.order ? -1 : 1) : a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1))
}

const sameName = (a: string, b: string) => a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase()

/** 新增標籤；已經有同名的（不分大小寫）就回傳那個標籤的 ID。 */
export function addLabel(doc: Y.Doc, input: { name: string; description?: string; color?: string }): string {
  const name = input.name.trim()
  if (!name) throw new Error('名稱不能是空的')
  const labels = readLabels(doc)
  const same = labels.find((l) => sameName(l.name, name))
  if (same) return same.id
  const id = newId()
  // 排在最後：順序用固定寬度的數字字串，排序跟字串比較一致
  const last = labels.reduce((max, l) => Math.max(max, Number.parseInt(l.order, 10) || 0), 0)
  doc.transact(() => {
    const m = new Y.Map<unknown>()
    labelsMap(doc).set(id, m)
    m.set('name', name)
    m.set('description', (input.description ?? '').trim())
    m.set('color', input.color || OPTION_COLORS[labels.length % OPTION_COLORS.length]!)
    m.set('order', String(last + 1).padStart(6, '0'))
  })
  return id
}

export function updateLabel(doc: Y.Doc, id: string, patch: Partial<Pick<Label, 'name' | 'description' | 'color' | 'auto'>>) {
  const m = labelsMap(doc).get(id)
  if (!(m instanceof Y.Map)) return
  doc.transact(() => {
    if (patch.name !== undefined && patch.name.trim()) m.set('name', patch.name.trim())
    if (patch.description !== undefined) m.set('description', patch.description.trim())
    if (patch.color !== undefined) m.set('color', patch.color)
    if (patch.auto !== undefined) m.set('auto', patch.auto)
  })
}

/** 刪掉標籤：筆記上的這個 ID 在讀取時會被忽略（跟人員一樣），不用逐篇清。 */
export function deleteLabel(doc: Y.Doc, id: string) {
  labelsMap(doc).delete(id)
}

/** 把標籤往上或往下移一格（跟相鄰的交換順序）。 */
export function moveLabel(doc: Y.Doc, id: string, delta: -1 | 1) {
  const labels = readLabels(doc)
  const i = labels.findIndex((l) => l.id === id)
  const j = i + delta
  if (i < 0 || j < 0 || j >= labels.length) return
  ;[labels[i], labels[j]] = [labels[j]!, labels[i]!]
  doc.transact(() => labels.forEach((l, k) => labelsMap(doc).get(l.id)?.set('order', String(k + 1).padStart(6, '0'))))
}

// ── 筆記上的標籤 ──

function nodeMap(doc: Y.Doc, nodeId: string): Y.Map<unknown> | null {
  const m = nodesMap(doc).get(nodeId)
  return m instanceof Y.Map ? m : null
}

export const LABEL_KEY = 'label:'
export const SUGGEST_KEY = 'suggest:'
export const DISMISS_KEY = 'dismiss:'

/** 筆記上的標籤（已刪除的標籤會被忽略；`known` 不給就不過濾）。 */
export function readNodeLabels(doc: Y.Doc, nodeId: string, known?: ReadonlySet<string>): NodeLabels {
  const out: NodeLabels = { labels: new Map(), suggested: new Map(), dismissed: new Set(), classified: null }
  const node = nodeMap(doc, nodeId)
  if (!node) return out
  const keep = (id: string) => !known || known.has(id)
  const suggested: [string, number][] = []
  node.forEach((v, k) => {
    if (k.startsWith(LABEL_KEY)) {
      const id = k.slice(LABEL_KEY.length)
      if (keep(id)) out.labels.set(id, v === 'auto' ? 'auto' : 'user')
    } else if (k.startsWith(SUGGEST_KEY)) {
      const id = k.slice(SUGGEST_KEY.length)
      if (keep(id) && typeof v === 'number') suggested.push([id, v])
    } else if (k.startsWith(DISMISS_KEY)) out.dismissed.add(k.slice(DISMISS_KEY.length))
  })
  for (const [id, v] of suggested) if (!out.labels.has(id)) out.suggested.set(id, v)
  const c = node.get('classified') as Partial<ClassifiedMark> | undefined
  if (c && typeof c === 'object' && typeof c.hash === 'string')
    out.classified = { hash: c.hash, model: String(c.model ?? ''), rev: String(c.rev ?? ''), at: Number(c.at ?? 0) }
  return out
}

/** 手動貼標籤（也會清掉「拿掉過」的紀錄和建議）。 */
export function addNodeLabel(doc: Y.Doc, nodeId: string, labelId: string, source: LabelSource = 'user') {
  const node = nodeMap(doc, nodeId)
  if (!node) return
  doc.transact(() => {
    node.set(LABEL_KEY + labelId, source)
    node.delete(SUGGEST_KEY + labelId)
    if (source === 'user') node.delete(DISMISS_KEY + labelId)
  })
}

/** 拿掉標籤，並記下來：之後自動分類不會再貼回來。 */
export function removeNodeLabel(doc: Y.Doc, nodeId: string, labelId: string) {
  const node = nodeMap(doc, nodeId)
  if (!node) return
  doc.transact(() => {
    node.delete(LABEL_KEY + labelId)
    node.delete(SUGGEST_KEY + labelId)
    node.set(DISMISS_KEY + labelId, true)
  })
}

/** 接受建議：變成貼著的標籤（來源算自動分類）。 */
export function acceptSuggestion(doc: Y.Doc, nodeId: string, labelId: string) {
  addNodeLabel(doc, nodeId, labelId, 'auto')
}

/** 關掉建議：一樣記成「拿掉過」。 */
export function dismissSuggestion(doc: Y.Doc, nodeId: string, labelId: string) {
  removeNodeLabel(doc, nodeId, labelId)
}

/** 有貼這個標籤的節點 ID。 */
export function nodesWithLabel(doc: Y.Doc, labelId: string): string[] {
  const out: string[] = []
  nodesMap(doc).forEach((m, id) => {
    if (m instanceof Y.Map && m.has(LABEL_KEY + labelId)) out.push(id)
  })
  return out
}

/** 每個節點貼著哪些標籤（節點 ID → 標籤 ID；沒貼的節點不在裡面）。側欄的色點用：一次掃完，不要每個節點各掃一次。 */
export function labelsByNode(doc: Y.Doc): Map<string, string[]> {
  const out = new Map<string, string[]>()
  nodesMap(doc).forEach((m, id) => {
    if (!(m instanceof Y.Map)) return
    for (const key of m.keys()) {
      if (!key.startsWith(LABEL_KEY)) continue
      const list = out.get(id)
      if (list) list.push(key.slice(LABEL_KEY.length))
      else out.set(id, [key.slice(LABEL_KEY.length)])
    }
  })
  return out
}

// ── 自動分類 ──

/** 送給決策模型的「都不符合」選項（固定的鍵，不會跟標籤 ID 撞到：標籤 ID 是 UUID）。 */
export const NONE_CHOICE = 'none'

/** 字串雜湊（FNV-1a 64 位元，十六進位）：只用來判斷「內容變了沒」，不需要防碰撞攻擊。 */
export function contentHash(text: string): string {
  let h = 0xcbf29ce484222325n
  const prime = 0x100000001b3n
  for (let i = 0; i < text.length; i++) {
    h ^= BigInt(text.charCodeAt(i))
    h = (h * prime) & 0xffffffffffffffffn
  }
  return h.toString(16).padStart(16, '0')
}

/** 參加自動分類的標籤清單的版本：ID、名稱、說明有變就不一樣（順序、顏色不影響）。 */
export function labelsRevision(labels: readonly Label[]): string {
  const parts = labels
    .filter((l) => l.auto)
    .map((l) => `${l.id}\u0000${l.name}\u0000${l.description}`)
    .sort()
  return contentHash(parts.join('\u0001'))
}

/** 一篇筆記要不要（重新）分類：內容、模型、標籤清單都跟上次一樣就跳過。 */
export function needsClassification(mark: ClassifiedMark | null, hash: string, model: string, rev: string): boolean {
  return !mark || mark.hash !== hash || mark.model !== model || mark.rev !== rev
}

export interface ClassificationResult {
  /** 選中的標籤 ID，或 NONE_CHOICE。 */
  choice: string
  confidence: number
}

export type ClassificationOutcome = 'applied' | 'suggested' | 'none' | 'skipped'

/**
 * 把分類結果寫進筆記（§3.3 的表）：信心 ≥ 門檻直接貼上、低於門檻當成建議；
 * 「都不符合」、已經貼著、被拿掉過、已刪除的標籤都不動。不管結果如何都更新 `classified`。
 */
export function applyClassification(
  doc: Y.Doc,
  nodeId: string,
  result: ClassificationResult,
  opts: { threshold: number; mark: Omit<ClassifiedMark, 'at'>; now?: number },
): ClassificationOutcome {
  const node = nodeMap(doc, nodeId)
  if (!node) return 'skipped'
  const known = new Set(readLabels(doc).map((l) => l.id))
  const current = readNodeLabels(doc, nodeId)
  let outcome: ClassificationOutcome = 'none'
  doc.transact(() => {
    node.set('classified', { ...opts.mark, at: opts.now ?? Date.now() })
    const id = result.choice
    if (id === NONE_CHOICE) return
    if (!known.has(id) || current.labels.has(id) || current.dismissed.has(id)) {
      outcome = 'skipped'
      return
    }
    if (result.confidence >= opts.threshold) {
      node.set(LABEL_KEY + id, 'auto')
      node.delete(SUGGEST_KEY + id)
      outcome = 'applied'
    } else {
      node.set(SUGGEST_KEY + id, result.confidence)
      outcome = 'suggested'
    }
  })
  return outcome
}

// ── 工作區的分類設定（所有成員共用） ──

export interface ClassifySettings {
  /** 自動分類開關（預設關）。 */
  enabled: boolean
  /** 信心高於這個值直接貼上，低於只顯示建議（0–1）。 */
  threshold: number
}

export const DEFAULT_THRESHOLD = 0.8

const settingsMap = (doc: Y.Doc) => doc.getMap('classify') as Y.Map<unknown>

export function readClassifySettings(doc: Y.Doc): ClassifySettings {
  const m = settingsMap(doc)
  const t = m.get('threshold')
  return {
    enabled: m.get('enabled') === true,
    threshold: typeof t === 'number' && t >= 0 && t <= 1 ? t : DEFAULT_THRESHOLD,
  }
}

export function setClassifySettings(doc: Y.Doc, patch: Partial<ClassifySettings>) {
  const m = settingsMap(doc)
  doc.transact(() => {
    if (patch.enabled !== undefined) m.set('enabled', patch.enabled)
    if (patch.threshold !== undefined) m.set('threshold', Math.min(1, Math.max(0, patch.threshold)))
  })
}
