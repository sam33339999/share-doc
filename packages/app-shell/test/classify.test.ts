import type { AiRequest, DocRegistry, Host } from '@share-doc/host-api'
import { addLabel, addNodeLabel, createNode, NONE_CHOICE, readNodeLabels, setClassifySettings, updateLabel } from '@share-doc/model'
import { describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { buildQuestion, classifyNote, noteContent, planBatch, runBatch } from '../src/ai/classify'
import { DECISION } from '../src/ai/protocols'

const MAX_STATE_CHARS = DECISION.jev.maxStateChars

const LONG = '這週的會議討論了下一季的預算、產品上市時程，還有每個人負責的部分。'.repeat(3)
const target = { provider: 'jev' as const, baseUrl: 'https://api.typesafe.ai', model: 'jev-1.14.0' }

function setup() {
  const ws = new Y.Doc()
  const id = createNode(ws, { kind: 'note', title: '週會' })
  const work = addLabel(ws, { name: '工作', description: '公司的會議和專案' })
  const life = addLabel(ws, { name: '生活' })
  const note = new Y.Doc()
  note.getText('body').insert(0, LONG)
  return { ws, id, work, life, note }
}

/** 假的 Host：決策模型固定回答 choice / confidence，記下送出的請求。 */
function fakeHost(answer: () => { choice: string; confidence: number }) {
  const sent: AiRequest[] = []
  const host = {
    platform: 'desktop',
    aiRequest: vi.fn(async (req: AiRequest) => {
      sent.push(req)
      const a = answer()
      return { status: 200, body: JSON.stringify({ model: 'jev-1.14.0', answers: { label: { type: 'choice', ...a, probabilities: { [a.choice]: a.confidence } } } }) }
    }),
  } as unknown as Host
  return { host, sent }
}

describe('送出的題目', () => {
  it('每個參加自動分類的標籤一項（名稱：說明），加上「都不符合」；沒有標籤時是 null', () => {
    const { ws, work, life } = setup()
    updateLabel(ws, life, { auto: false })
    const labels = [
      { id: work, name: '工作', description: '公司的會議和專案', color: '', order: '1', auto: true },
      { id: life, name: '生活', description: '', color: '', order: '2', auto: false },
    ]
    const q = buildQuestion('內容', labels, 'jev')!
    expect(Object.keys(q.choices)).toEqual([work, NONE_CHOICE])
    expect(q.choices[work]).toBe('工作: 公司的會議和專案')
    expect(buildQuestion('內容', [labels[1]!], 'jev')).toBeNull()
  })

  it('內容是標題＋正文，太長截斷', () => {
    expect(noteContent('週會', 'abc', 'jev').text).toBe('# 週會\n\nabc')
    const long = noteContent('', 'x'.repeat(MAX_STATE_CHARS + 10), 'jev')
    expect(long.truncated).toBe(true)
    expect(long.text).toHaveLength(MAX_STATE_CHARS)
  })
})

describe('分類一篇筆記', () => {
  it('信心高：貼上；內容沒變就不再送；內容變了、標籤說明變了才重送', async () => {
    const { ws, id, work, note } = setup()
    const { host, sent } = fakeHost(() => ({ choice: work, confidence: 0.92 }))
    expect((await classifyNote(host, ws, id, note, target)).outcome).toBe('applied')
    expect(readNodeLabels(ws, id).labels.get(work)).toBe('auto')
    const body = JSON.parse(sent[0]!.body!)
    expect(body.state).toContain('# 週會')
    expect(sent[0]).toMatchObject({ slot: 'decision', url: 'https://api.typesafe.ai/v1/systemone' })

    expect((await classifyNote(host, ws, id, note, target)).outcome).toBe('unchanged')
    expect(sent).toHaveLength(1)
    note.getText('body').insert(0, '補充：')
    await classifyNote(host, ws, id, note, target)
    expect(sent).toHaveLength(2)
    updateLabel(ws, work, { description: '新的說明' })
    await classifyNote(host, ws, id, note, target)
    expect(sent).toHaveLength(3)
    // 手動「立即分類」：不管有沒有變都送
    await classifyNote(host, ws, id, note, target, { force: true })
    expect(sent).toHaveLength(4)
  })

  it('信心低於工作區的門檻：變成建議', async () => {
    const { ws, id, work, note } = setup()
    setClassifySettings(ws, { threshold: 0.95 })
    const { host } = fakeHost(() => ({ choice: work, confidence: 0.9 }))
    expect((await classifyNote(host, ws, id, note, target)).outcome).toBe('suggested')
    expect(readNodeLabels(ws, id).suggested.get(work)).toBe(0.9)
  })

  it('太短、沒有標籤：不送', async () => {
    const { ws, id, note } = setup()
    const { host, sent } = fakeHost(() => ({ choice: NONE_CHOICE, confidence: 1 }))
    const short = new Y.Doc()
    short.getText('body').insert(0, '短')
    expect((await classifyNote(host, ws, id, short, target)).outcome).toBe('too-short')
    const empty = new Y.Doc()
    const id2 = createNode(empty, { kind: 'note', title: 'x' })
    expect((await classifyNote(host, empty, id2, note, target)).outcome).toBe('no-labels')
    expect(sent).toHaveLength(0)
  })

  it('端點回錯誤：丟出給人看的訊息', async () => {
    const { ws, id, note } = setup()
    const host = { platform: 'desktop', aiRequest: async () => ({ status: 401, body: '{"error":{"message":"bad key"}}' }) } as unknown as Host
    await expect(classifyNote(host, ws, id, note, target)).rejects.toThrow('HTTP 401：bad key')
    expect(readNodeLabels(ws, id).classified).toBeNull()
  })
})

describe('批次', () => {
  it('只挑需要分類的筆記，估計字數；跑完、單篇失敗不中斷', async () => {
    const { ws, id, work, note } = setup()
    const id2 = createNode(ws, { kind: 'note', title: '短的' })
    const id3 = createNode(ws, { kind: 'note', title: '另一篇' })
    const docs = new Map<string, Y.Doc>([[id, note]])
    const short = new Y.Doc()
    short.getText('body').insert(0, '短')
    docs.set(id2, short)
    const other = new Y.Doc()
    other.getText('body').insert(0, LONG)
    docs.set(id3, other)
    const registry = { acquire: async (d: string) => docs.get(d) ?? new Y.Doc(), release: () => {} } as unknown as DocRegistry

    const plan = await planBatch(registry, ws, target, false)
    expect(plan.ids.sort()).toEqual([id, id3].sort())
    expect(plan.chars).toBeGreaterThan(LONG.length * 2)

    let n = 0
    const host = {
      platform: 'desktop',
      aiRequest: async () =>
        n++ === 0
          ? { status: 500, body: 'oops' }
          : { status: 200, body: JSON.stringify({ answers: { label: { choice: work, confidence: 0.99 } } }) },
    } as unknown as Host
    const progress: number[] = []
    const r = await runBatch(host, registry, ws, plan.ids, target, { concurrency: 1, onProgress: (d, f) => progress.push(d + f) })
    expect(r).toMatchObject({ done: 1, failed: 1, applied: 1, suggested: 0, none: 0 })
    expect(progress).toEqual([1, 2])

    // 分過的不再列入；全部重新分類會列入
    addNodeLabel(ws, id, work)
    expect((await planBatch(registry, ws, target, false)).ids).toHaveLength(1)
    expect((await planBatch(registry, ws, target, true)).ids).toHaveLength(2)
  })
})

describe('同一篇同時分類', () => {
  it('上一次還沒回來時回報 busy（不是 unchanged），之後再送會用最新的內容', async () => {
    const { ws, id, work, note } = setup()
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const sent: string[] = []
    const host = {
      platform: 'desktop',
      aiRequest: async (req: AiRequest) => {
        sent.push(JSON.parse(req.body!).state)
        if (sent.length === 1) await gate
        return { status: 200, body: JSON.stringify({ answers: { label: { choice: work, confidence: 0.5 } } }) }
      },
    } as unknown as Host
    const first = classifyNote(host, ws, id, note, target)
    note.getText('body').insert(0, '新的內容：')
    expect((await classifyNote(host, ws, id, note, target)).outcome).toBe('busy')
    release()
    await first
    await classifyNote(host, ws, id, note, target)
    expect(sent).toHaveLength(2)
    expect(sent[1]).toContain('新的內容')
  })
})
