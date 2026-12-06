// Database Doc 的寫入操作（UI 端，透過 Yjs）。結構約定見 crates/core/src/db/model.rs，兩邊必須一致。
import { generateKeyBetween } from 'fractional-indexing'
import * as Y from 'yjs'
import { newId } from './ids'

export type PropType =
  | 'title' | 'text' | 'number' | 'select' | 'multi_select' | 'date' | 'checkbox' | 'url'
  | 'relation' | 'rollup' | 'formula' | 'person' | 'file' | 'image'

export const PROP_TYPES: PropType[] = [
  'text', 'number', 'select', 'multi_select', 'date', 'checkbox', 'url', 'person', 'file', 'image', 'relation', 'rollup', 'formula',
]

export const ROLLUP_FNS = [
  'count', 'count_values', 'count_unique', 'sum', 'average', 'min', 'max', 'earliest', 'latest',
  'percent_checked', 'percent_not_empty', 'show_original', 'show_unique',
] as const
export type RollupFn = (typeof ROLLUP_FNS)[number]

export const OPTION_COLORS = ['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red'] as const

export interface SelectOption {
  id: string
  name: string
  color: string
}

export interface RollupDef {
  relation: string
  target: string
  fn: RollupFn
}

export interface PropDef {
  id: string
  name: string
  type: PropType
  order: string
  options: SelectOption[]
  target?: string
  rollup?: RollupDef
  formula?: string
  /** relation 最多能連幾筆；1 是「只能連一筆」。沒有設定就不限。 */
  limit?: number
}

export type ViewType = 'table' | 'board' | 'calendar' | 'list' | 'gallery'

export interface FilterDef {
  prop: string
  op: string
  value?: unknown
}

export interface SortDef {
  prop: string
  desc?: boolean
}

export interface ViewDef {
  id: string
  name: string
  type: ViewType
  order: string
  filters: FilterDef[]
  filterMode: 'and' | 'or'
  sorts: SortDef[]
  groupBy: string | null
  /** 日曆檢視：依哪個日期欄位排在格子裡。 */
  dateProp: string | null
  hidden: string[]
  widths: Record<string, number>
  /** 相簿檢視的封面：'body'（正文的第一張圖）或 file / image 欄位的 ID；null 是不顯示。 */
  cover: string | null
}

export const TITLE_PROP = 'title'
export const DEFAULT_VIEW = 'default'

const schemaMap = (doc: Y.Doc) => doc.getMap('schema') as Y.Map<Y.Map<unknown>>
export const rowsMap = (doc: Y.Doc) => doc.getMap('rows') as Y.Map<Y.Map<unknown>>
const viewsMap = (doc: Y.Doc) => doc.getMap('views') as Y.Map<Y.Map<unknown>>

function setAll(m: Y.Map<unknown>, fields: Record<string, unknown>) {
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) m.delete(k)
    else m.set(k, v)
  }
}

function lastOrder(orders: string[]) {
  const sorted = orders.filter(Boolean).sort()
  return generateKeyBetween(sorted.at(-1) ?? null, null)
}

/** 確保 Database 有標題欄位和一個預設檢視。用固定的 ID，兩個副本同時初始化也不會重複。 */
export function initDatabase(doc: Y.Doc, names: { title: string; view: string }) {
  doc.transact(() => {
    if (!schemaMap(doc).has(TITLE_PROP)) {
      const m = new Y.Map<unknown>()
      schemaMap(doc).set(TITLE_PROP, m)
      setAll(m, { name: names.title, type: 'title', order: 'a0' })
    }
    if (viewsMap(doc).size === 0) {
      const m = new Y.Map<unknown>()
      viewsMap(doc).set(DEFAULT_VIEW, m)
      setAll(m, { name: names.view, type: 'table', order: 'a0', filters: [], filterMode: 'and', sorts: [], groupBy: null, hidden: [], widths: {} })
    }
  })
}

// ── 欄位 ──

export function readProps(doc: Y.Doc): PropDef[] {
  const out: PropDef[] = []
  schemaMap(doc).forEach((m, id) => {
    if (!(m instanceof Y.Map)) return
    const type = m.get('type') as PropType
    if (!type) return
    out.push({
      id,
      name: String(m.get('name') ?? ''),
      type,
      order: String(m.get('order') ?? ''),
      options: (m.get('options') as SelectOption[] | undefined) ?? [],
      target: (m.get('target') as string | undefined) ?? undefined,
      rollup: (m.get('rollup') as RollupDef | undefined) ?? undefined,
      formula: (m.get('formula') as string | undefined) ?? undefined,
      limit: typeof m.get('limit') === 'number' && (m.get('limit') as number) >= 1 ? (m.get('limit') as number) : undefined,
    })
  })
  return out.sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : a.id < b.id ? -1 : 1))
}

export function addProp(doc: Y.Doc, def: { name: string; type: PropType } & Partial<Omit<PropDef, 'id' | 'order'>>): string {
  const id = newId()
  const order = lastOrder(readProps(doc).map((p) => p.order))
  doc.transact(() => {
    const m = new Y.Map<unknown>()
    schemaMap(doc).set(id, m)
    setAll(m, { ...def, order, options: def.options ?? (def.type === 'select' || def.type === 'multi_select' ? [] : undefined) })
  })
  return id
}

/** 修改欄位設定。改型別時**不動已存的資料**，讀取時才轉型（見 Rust 的 stored_value）。 */
export function updateProp(doc: Y.Doc, id: string, patch: Partial<Omit<PropDef, 'id'>>) {
  const m = schemaMap(doc).get(id)
  if (!m || (id === TITLE_PROP && patch.type && patch.type !== 'title')) return
  doc.transact(() => {
    setAll(m, patch as Record<string, unknown>)
    if ((patch.type === 'select' || patch.type === 'multi_select') && !m.get('options')) m.set('options', [])
  })
}

export function deleteProp(doc: Y.Doc, id: string) {
  if (id === TITLE_PROP) return
  doc.transact(() => {
    schemaMap(doc).delete(id)
    // 檢視裡引用這個欄位的設定一起清掉
    for (const v of readViews(doc)) {
      updateView(doc, v.id, {
        filters: v.filters.filter((f) => f.prop !== id),
        sorts: v.sorts.filter((s) => s.prop !== id),
        groupBy: v.groupBy === id ? null : v.groupBy,
        dateProp: v.dateProp === id ? null : v.dateProp,
        hidden: v.hidden.filter((h) => h !== id),
      })
    }
  })
}

export function moveProp(doc: Y.Doc, id: string, beforeId: string | null) {
  const props = readProps(doc).filter((p) => p.id !== id)
  const idx = beforeId ? props.findIndex((p) => p.id === beforeId) : props.length
  const a = props[idx - 1]?.order ?? null
  const b = props[idx]?.order ?? null
  schemaMap(doc).get(id)?.set('order', generateKeyBetween(a, b))
}

/** 新增 select 選項，回傳選項 ID。同名的選項已存在時直接回傳它。 */
export function addOption(doc: Y.Doc, propId: string, name: string): string {
  const m = schemaMap(doc).get(propId)
  const options = ((m?.get('options') as SelectOption[] | undefined) ?? []).slice()
  const existing = options.find((o) => o.name === name)
  if (existing) return existing.id
  const id = newId()
  options.push({ id, name, color: OPTION_COLORS[options.length % OPTION_COLORS.length]! })
  m?.set('options', options)
  return id
}

export function updateOption(doc: Y.Doc, propId: string, optionId: string, patch: Partial<Omit<SelectOption, 'id'>>) {
  const m = schemaMap(doc).get(propId)
  const options = ((m?.get('options') as SelectOption[] | undefined) ?? []).map((o) => (o.id === optionId ? { ...o, ...patch } : o))
  m?.set('options', options)
}

export function deleteOption(doc: Y.Doc, propId: string, optionId: string) {
  const m = schemaMap(doc).get(propId)
  m?.set('options', ((m.get('options') as SelectOption[] | undefined) ?? []).filter((o) => o.id !== optionId))
}

// ── 資料列 ──

export function rowIds(doc: Y.Doc): string[] {
  return [...rowsMap(doc).keys()]
}

export function readRow(doc: Y.Doc, rowId: string): Record<string, unknown> | null {
  const m = rowsMap(doc).get(rowId)
  return m instanceof Y.Map ? m.toJSON() : null
}

export function rowOrder(doc: Y.Doc, rowId: string): string {
  return String(rowsMap(doc).get(rowId)?.get('_order') ?? '')
}

export function addRow(doc: Y.Doc, values: Record<string, unknown> = {}, opts: { id?: string; after?: string | null } = {}): string {
  const id = opts.id ?? newId()
  const orders = [...rowsMap(doc).values()].map((m) => String(m.get('_order') ?? '')).filter(Boolean).sort()
  let order: string
  if (opts.after) {
    const a = rowOrder(doc, opts.after)
    const next = orders.find((o) => o > a) ?? null
    order = generateKeyBetween(a || null, next)
  } else {
    order = lastOrder(orders)
  }
  doc.transact(() => {
    const m = new Y.Map<unknown>()
    rowsMap(doc).set(id, m)
    setAll(m, { _order: order, _created: Date.now(), ...values })
  })
  return id
}

export function setCell(doc: Y.Doc, rowId: string, propId: string, value: unknown) {
  const m = rowsMap(doc).get(rowId)
  if (!m || propId.startsWith('_')) return
  if (value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0)) m.delete(propId)
  else m.set(propId, value)
}

export function deleteRow(doc: Y.Doc, rowId: string) {
  rowsMap(doc).delete(rowId)
}

/** 把 rowId 移到 before 和 after 兩列之間（手動排序、看板拖曳）。 */
export function moveRow(doc: Y.Doc, rowId: string, before: string | null, after: string | null) {
  const a = before ? rowOrder(doc, before) || null : null
  const b = after ? rowOrder(doc, after) || null : null
  let order: string
  try {
    order = generateKeyBetween(a, b && a && b <= a ? null : b)
  } catch {
    order = generateKeyBetween(a, null)
  }
  rowsMap(doc).get(rowId)?.set('_order', order)
}

// ── 檢視 ──

export function readViews(doc: Y.Doc): ViewDef[] {
  const out: ViewDef[] = []
  viewsMap(doc).forEach((m, id) => {
    if (!(m instanceof Y.Map)) return
    out.push({
      id,
      name: String(m.get('name') ?? ''),
      type: (m.get('type') as ViewType) ?? 'table',
      order: String(m.get('order') ?? ''),
      filters: (m.get('filters') as FilterDef[]) ?? [],
      filterMode: (m.get('filterMode') as 'and' | 'or') ?? 'and',
      sorts: (m.get('sorts') as SortDef[]) ?? [],
      groupBy: (m.get('groupBy') as string | null) ?? null,
      dateProp: (m.get('dateProp') as string | null) ?? null,
      hidden: (m.get('hidden') as string[]) ?? [],
      widths: (m.get('widths') as Record<string, number>) ?? {},
      cover: (m.get('cover') as string | null) ?? null,
    })
  })
  return out.sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : a.id < b.id ? -1 : 1))
}

export function addView(
  doc: Y.Doc,
  type: ViewType,
  name: string,
  groupBy: string | null = null,
  dateProp: string | null = null,
  extra: { hidden?: string[]; cover?: string | null } = {},
): string {
  const id = newId()
  const order = lastOrder(readViews(doc).map((v) => v.order))
  doc.transact(() => {
    const m = new Y.Map<unknown>()
    viewsMap(doc).set(id, m)
    setAll(m, { name, type, order, filters: [], filterMode: 'and', sorts: [], groupBy, dateProp, hidden: extra.hidden ?? [], widths: {}, cover: extra.cover ?? null })
  })
  return id
}

export function updateView(doc: Y.Doc, id: string, patch: Partial<Omit<ViewDef, 'id'>>) {
  const m = viewsMap(doc).get(id)
  if (m) doc.transact(() => setAll(m, patch as Record<string, unknown>))
}

export function deleteView(doc: Y.Doc, id: string) {
  if (viewsMap(doc).size > 1) viewsMap(doc).delete(id)
}

/** 篩選條件可用的運算子（依欄位型別）。 */
export function filterOps(type: PropType): string[] {
  switch (type) {
    case 'number':
      return ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is_empty', 'is_not_empty']
    case 'checkbox':
      return ['is_checked', 'is_not_checked']
    case 'select':
      return ['is', 'is_not', 'is_empty', 'is_not_empty']
    case 'multi_select':
    case 'relation':
    case 'person':
    case 'file':
    case 'image':
      return ['contains', 'not_contains', 'is_empty', 'is_not_empty']
    case 'date':
      return ['is', 'before', 'after', 'on_or_before', 'on_or_after', 'is_empty', 'is_not_empty']
    case 'rollup':
    case 'formula':
      return ['contains', 'equals', 'eq', 'gt', 'lt', 'is_checked', 'is_empty', 'is_not_empty']
    default:
      return ['contains', 'not_contains', 'equals', 'not_equals', 'starts_with', 'ends_with', 'is_empty', 'is_not_empty']
  }
}

/** 儲存格裡放檔案的欄位（file：任何檔案；image：只收圖片，儲存格直接顯示縮圖）。存的格式一樣，見 fileEntries。 */
export const isFileType = (type: PropType) => type === 'file' || type === 'image'

/** 一列只會有一個值：select，或設定成「只能連一筆」的 relation。 */
export const isSingleValue = (prop: Pick<PropDef, 'type' | 'limit'>) =>
  prop.type === 'select' || (prop.type === 'relation' && prop.limit === 1)

/**
 * select / multi_select 儲存格裡目前有效的選項 id：去掉重複、去掉已刪除的選項。
 * 舊資料裡 multi_select 可能是單一字串，也當成一個選項。
 */
export function selectedOptionIds(prop: Pick<PropDef, 'options'>, value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? [value] : []
  const ids = raw.filter((x): x is string => typeof x === 'string' && prop.options.some((o) => o.id === x))
  return [...new Set(ids)]
}

/**
 * relation 儲存格裡目前有效的 rowId：去掉重複，有給 exists 就去掉不存在的列；
 * 「只能連一筆」時只取第一筆（舊資料可能存了好幾筆）。跟 Rust 查詢端的規則一致。
 */
export function linkedRowIds(prop: Pick<PropDef, 'limit'>, value: unknown, exists?: (id: string) => boolean): string[] {
  const raw = Array.isArray(value) ? value : []
  const ids = [...new Set(raw.filter((x): x is string => typeof x === 'string' && (!exists || exists(x))))]
  return prop.limit ? ids.slice(0, prop.limit) : ids
}

// ── 看板 ──
// 看板欄的 key：select / multi_select 是選項 id，relation 是目標資料庫的 rowId，'' 是「無值」；
// checkbox 是 'true' / 'false'。

/** 看板可以用來分組的欄位型別。 */
export const BOARD_GROUP_TYPES: readonly PropType[] = ['select', 'multi_select', 'person', 'relation', 'checkbox']

/** 在某一欄按「新增」時，新列的分組欄位值。 */
export function boardColumnValue(type: PropType, key: string): unknown {
  if (type === 'checkbox') return key === 'true' || undefined
  if (!key) return undefined
  return type === 'select' ? key : [key]
}

/**
 * 卡片從 from 欄拖到 to 欄之後，分組欄位的新值。
 * - 單一值（select、只能連一筆的 relation、checkbox）：直接換成 to。
 * - 多個值（multi_select、不限筆數的 relation）：把 from 換成 to，其他值不動；
 *   本來就有 to 就只移除 from；拖到「無值」只移除 from。
 * 寫回時順便清掉重複和已經不存在的值（relation 用 exists 判斷目標列是否存在）。
 */
export function boardMoveValue(
  prop: Pick<PropDef, 'type' | 'options' | 'limit'>,
  current: unknown,
  from: string,
  to: string,
  exists?: (id: string) => boolean,
): unknown {
  if (prop.type === 'checkbox' || prop.type === 'select') return boardColumnValue(prop.type, to) ?? null
  if (isSingleValue(prop)) return to ? [to] : null
  // relation、person：exists 判斷目標列 / 人員是否存在；選項則看欄位自己的 options
  const ids = (prop.type === 'relation' || prop.type === 'person' ? linkedRowIds({}, current, exists) : selectedOptionIds(prop, current)).filter((id) => id !== from)
  if (to && !ids.includes(to)) ids.push(to)
  return ids
}

export const opNeedsValue = (op: string) => !['is_empty', 'is_not_empty', 'is_checked', 'is_not_checked'].includes(op)
