import type { AiRequest, DocRegistry, Host } from '@share-doc/host-api'
import { addLabel, createNode, readLabels, trashNode } from '@share-doc/model'
import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { MAX_SUGGESTIONS, parseSuggestions, pickEvenly, SAMPLE_CHARS, SAMPLE_NOTES, sampleNotes, suggestLabels, suggestPrompt } from '../src/ai/suggest-labels'

const LONG = '這週的會議討論了下一季的預算、產品上市時程，還有每個人負責的部分。'.repeat(3)

function workspace(notes: { title: string; body: string }[]) {
  const ws = new Y.Doc()
  const docs = new Map<string, Y.Doc>()
  const ids = notes.map((n) => {
    const id = createNode(ws, { kind: 'note', title: n.title })
    const d = new Y.Doc()
    d.getText('body').insert(0, n.body)
    docs.set(id, d)
    return id
  })
  let open = 0
  const registry = {
    acquire: async (id: string) => (open++, docs.get(id)!),
    release: () => void open--,
  } as unknown as DocRegistry
  return { ws, ids, registry, open: () => open }
}

describe('取樣', () => {
  it('平均挑、保持順序', () => {
    expect(pickEvenly([1, 2, 3], 5)).toEqual([1, 2, 3])
    expect(pickEvenly([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 5)).toEqual([0, 2, 4, 6, 8])
  })

  it('跳過太短的、垃圾桶裡的；每篇只留開頭；用完的文件都放掉', async () => {
    const w = workspace([
      { title: '週會', body: LONG },
      { title: '短', body: '太短' },
      { title: '丟掉的', body: LONG },
      { title: '長文', body: 'x'.repeat(SAMPLE_CHARS * 3) },
    ])
    trashNode(w.ws, w.ids[2]!)
    const s = await sampleNotes(w.registry, w.ws)
    expect(s.map((x) => x.title)).toEqual(['週會', '長文'])
    expect(s[1]!.excerpt).toHaveLength(SAMPLE_CHARS)
    expect(w.open()).toBe(0)
  })

  it('筆記很多時最多取 SAMPLE_NOTES 篇', async () => {
    const w = workspace(Array.from({ length: SAMPLE_NOTES * 3 }, (_, i) => ({ title: `n${i}`, body: LONG })))
    expect(await sampleNotes(w.registry, w.ws)).toHaveLength(SAMPLE_NOTES)
  })
})

const samples = [
  { id: 'a', title: '週會', excerpt: '預算' },
  { id: 'b', title: '京都', excerpt: '旅行' },
]

describe('提示詞', () => {
  it('筆記編號、現有的標籤都在裡面', () => {
    const ws = new Y.Doc()
    addLabel(ws, { name: '工作', description: '公司的事' })
    const p = suggestPrompt(samples, readLabels(ws))
    expect(p).toContain('<note n="1" title="週會">')
    expect(p).toContain('<note n="2" title="京都">')
    expect(p).toContain('- 工作: 公司的事')
    expect(suggestPrompt(samples, [])).not.toContain('already has these labels')
  })
})

describe('解析建議', () => {
  const answer = (labels: unknown[]) => JSON.stringify({ labels })

  it('包在 ``` 裡、前後有話也看得懂；筆記編號換成標題', () => {
    const text = `好的，這是建議：\n\`\`\`json\n${answer([{ name: ' 工作 ', description: '公司的會議\n和預算', notes: [1, 1, 99, 'x'] }])}\n\`\`\`\n希望有幫助`
    expect(parseSuggestions(text, samples, [])).toEqual([{ name: '工作', description: '公司的會議 和預算', examples: ['週會'] }])
  })

  it('跟現有標籤同名（不分大小寫）、重複、沒有名稱的丟掉；最多 MAX_SUGGESTIONS 個', () => {
    const ws = new Y.Doc()
    addLabel(ws, { name: 'Work' })
    const many = Array.from({ length: MAX_SUGGESTIONS + 5 }, (_, i) => ({ name: `L${i}` }))
    const out = parseSuggestions(answer([{ name: 'work' }, { name: '生活' }, { name: '生活 ' }, { name: '' }, { description: 'x' }, null, ...many]), samples, readLabels(ws))!
    expect(out.map((s) => s.name).slice(0, 2)).toEqual(['生活', 'L0'])
    expect(out).toHaveLength(MAX_SUGGESTIONS)
    expect(out[0]).toEqual({ name: '生活', description: '', examples: [] })
  })

  it('太長的名稱和說明截斷', () => {
    const [s] = parseSuggestions(answer([{ name: 'n'.repeat(100), description: 'd'.repeat(1000) }]), samples, [])!
    expect(s!.name).toHaveLength(30)
    expect(s!.description).toHaveLength(200)
  })

  it('不是 JSON、形狀不對 → null；沒有建議 → 空陣列', () => {
    expect(parseSuggestions('抱歉我沒辦法', samples, [])).toBeNull()
    expect(parseSuggestions('{"labels": "x"}', samples, [])).toBeNull()
    expect(parseSuggestions('{"labels": []}', samples, [])).toEqual([])
  })
})

describe('suggestLabels', () => {
  const target = { protocol: 'openai' as const, baseUrl: 'http://x/v1', model: 'm' }
  const host = (body: string, sent: AiRequest[] = []) =>
    ({ platform: 'desktop', aiRequest: async (r: AiRequest) => (sent.push(r), { status: 200, body: JSON.stringify({ choices: [{ message: { content: body } }] }) }) }) as unknown as Host

  it('送到生成模型，回傳解析好的建議', async () => {
    const sent: AiRequest[] = []
    const out = await suggestLabels(host('{"labels":[{"name":"工作","description":"公司的事","notes":[1]}]}', sent), target, samples, [])
    expect(out).toEqual([{ name: '工作', description: '公司的事', examples: ['週會'] }])
    expect(sent[0]).toMatchObject({ slot: 'generative', url: 'http://x/v1/chat/completions' })
    expect(JSON.parse(sent[0]!.body!).messages[0].content).toContain('<note n="1"')
  })

  it('看不懂回答時丟出錯誤（帶著回答的開頭）', async () => {
    await expect(suggestLabels(host('我不知道'), target, samples, [])).rejects.toThrow('我不知道')
  })
})
