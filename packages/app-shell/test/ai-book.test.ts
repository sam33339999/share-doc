// AI 對話翻書（docs/ai-chat-spec.md §12）：turn_page 工具、系統提示、對話時怎麼用。
import type { AiRequest, Host } from '@share-doc/host-api'
import { beforeEach, describe, expect, it } from 'vitest'
import { bookInstructions, BOOK_TOOL_ROUNDS, TURN_PAGE_CHARS, turnedText, turnPageTool, turnTarget, type BookNav } from '../src/ai/book'
import { globalSlot, memoryChatStore, sendChat, setChatStore, useAiChat, type AttachedPage } from '../src/ai/chat'
import { MAX_TOOL_ROUNDS } from '../src/ai/client'
import { systemPrompt } from '../src/ai/context'

/** 假的閱讀器：十頁，第 n 頁的文字是「第 n 頁的內容」；第 7 頁是掃描頁（沒有文字）。 */
function reader(start = 2, total = 10) {
  let index = start
  const visited: number[] = []
  const label = (i: number) => `第 ${i + 1} 頁`
  const nav: BookNav = {
    unit: 'page',
    where: () => ({ index, total, label: label(index) }),
    go: async (to) => {
      index = to
      visited.push(to)
      return { location: { index, total, label: label(index) }, text: to === 6 ? '' : `第 ${to + 1} 頁的內容` }
    },
    toc: () => [{ label: '前言', index: 0 }, { label: '第一章\n開始', index: 3 }],
  }
  return { nav, visited, at: () => index }
}

beforeEach(() => setChatStore(memoryChatStore()))

describe('要翻到哪', () => {
  const at = { index: 2, total: 10, label: '' }
  it('頁碼從 1 算，優先於方向；下一頁、上一頁', () => {
    expect(turnTarget({ number: 7 }, at, 'page')).toBe(6)
    expect(turnTarget({ number: '4', direction: 'next' }, at, 'page')).toBe(3)
    expect(turnTarget({ direction: 'next' }, at, 'page')).toBe(3)
    expect(turnTarget({ direction: 'previous' }, at, 'page')).toBe(1)
  })
  it('超出範圍、已經在頭尾、什麼都沒給：丟錯（訊息給模型看）', () => {
    expect(() => turnTarget({ number: 11 }, at, 'page')).toThrow('the book has pages 1–10')
    expect(() => turnTarget({ number: 0 }, at, 'chapter')).toThrow('chapters 1–10')
    expect(() => turnTarget({ number: 2.5 }, at, 'page')).toThrow()
    expect(() => turnTarget({ direction: 'next' }, { ...at, index: 9 }, 'page')).toThrow('Already on the last page')
    expect(() => turnTarget({ direction: 'previous' }, { ...at, index: 0 }, 'page')).toThrow('Already on the first page')
    expect(() => turnTarget({}, at, 'page')).toThrow('Give either direction')
  })
})

describe('工具和系統提示', () => {
  it('翻過去之後回傳那裡的文字；沒有文字的頁說明看不到；太長的切掉', async () => {
    const r = reader()
    const seen: [string, string][] = []
    const tool = turnPageTool(r.nav, (id, at) => seen.push([id, at.label]))
    expect(tool.def.name).toBe('turn_page')
    const call = (id: string) => ({ call: { id, name: 'turn_page', input: {} } })
    expect(await tool.run({ direction: 'next' }, call('a'))).toBe('Now on page 4 of 10 ("第 4 頁"). The reader the user sees has moved there.\n\n第 4 頁的內容')
    expect(await tool.run({ number: 7 }, call('b'))).toContain('no extractable text')
    expect(r.visited).toEqual([3, 6])
    expect(seen).toEqual([['a', '第 4 頁'], ['b', '第 7 頁']])
    await expect(tool.run({ number: 99 }, call('c'))).rejects.toThrow('pages 1–10')
    expect(r.at()).toBe(6)
    const long = turnedText({ location: { index: 0, total: 3, label: '' }, text: 'x'.repeat(TURN_PAGE_CHARS + 5) }, 'chapter')
    expect(long).toContain('Now on chapter 1 of 3.')
    expect(long).toContain('cut off: 5 more characters in this chapter')
  })
  it('系統提示：現在在哪、總共幾頁、目錄；沒有書就不提', () => {
    const text = bookInstructions(reader().nav).join('\n')
    expect(text).toContain('The book has 10 pages; the user is on page 3.')
    expect(text).toContain('- 1: 前言\n- 4: 第一章 開始')
    const page = { kind: 'book' as const, title: '書', text: '內容', truncated: false }
    expect(systemPrompt(page, { book: reader().nav })).toContain('turn_page')
    expect(systemPrompt(page)).not.toContain('turn_page')
    expect(BOOK_TOOL_ROUNDS).toBeGreaterThan(MAX_TOOL_ROUNDS)
  })
})

describe('對話', () => {
  const openai = { protocol: 'openai' as const, baseUrl: 'http://x/v1', model: 'm' }
  const sse = (delta: unknown) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`
  const turn = (id: string, args: unknown) => sse({ tool_calls: [{ index: 0, id, function: { name: 'turn_page', arguments: JSON.stringify(args) } }] })
  type Body = { tools?: { function: { name: string } }[]; tool_choice?: unknown; messages: { role: string; content: string }[] }
  const turns = () => Object.values(useAiChat.getState().convs)[0]!.turns
  const hostWith = (replies: string[], bodies: Body[]) =>
    ({ platform: 'desktop', aiStream: async (req: AiRequest, onChunk: (t: string) => void) => (bodies.push(JSON.parse(req.body!)), onChunk(replies[Math.min(bodies.length, replies.length) - 1]!), { status: 200, body: '' }) }) as unknown as Host
  const pageOf = (nav: BookNav) => async (): Promise<AttachedPage> => ({ id: ':book:x', kind: 'book', title: '書 — 第 3 頁', text: '第 3 頁的內容', truncated: false, book: nav })

  it('模型翻兩次頁再回答：閱讀器跟著動，翻到哪記在回合上，內容交給模型但不留到下一輪', async () => {
    const r = reader()
    const bodies: Body[] = []
    const host = hostWith([turn('p1', { direction: 'next' }), turn('p2', { direction: 'next' }), sse({ content: '後面兩頁在講……' }), sse({ content: '好。' })], bodies)
    const slot = globalSlot('w1')
    await sendChat(slot, '幫我讀後面兩頁', { host, target: openai, page: pageOf(r.nav) })
    expect(r.visited).toEqual([3, 4])
    expect(turns().at(-1)).toMatchObject({
      status: 'done',
      content: '後面兩頁在講……',
      pages: [{ id: 'p1', label: '第 4 頁', status: 'done' }, { id: 'p2', label: '第 5 頁', status: 'done' }],
    })
    expect(bodies[0]!.tools!.map((x) => x.function.name)).toEqual(['turn_page'])
    expect(bodies[0]!.messages[0]!.content).toContain('the user is on page 3')
    expect(bodies[1]!.messages.at(-1)).toMatchObject({ role: 'tool' })
    expect(bodies[1]!.messages.at(-1)!.content).toContain('Now on page 4 of 10')
    expect(bodies[2]!.messages.at(-1)!.content).toContain('第 5 頁的內容')
    await sendChat(slot, '謝謝', { host, target: openai, page: pageOf(r.nav) })
    expect(bodies[3]!.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(JSON.stringify(bodies[3]!.messages)).not.toContain('第 5 頁的內容')
    // 下一輪的系統提示：使用者現在在翻過去的那一頁
    expect(bodies[3]!.messages[0]!.content).toContain('the user is on page 5')
  })

  it('翻不過去（已經在最後一頁）：錯誤交給模型，回合上標成失敗，閱讀器不動', async () => {
    const r = reader(9)
    const bodies: Body[] = []
    await sendChat(globalSlot('w1'), '下一頁', { host: hostWith([turn('p1', { direction: 'next' }), sse({ content: '已經是最後一頁。' })], bodies), target: openai, page: pageOf(r.nav) })
    expect(r.visited).toEqual([])
    expect(turns().at(-1)!.pages).toEqual([{ id: 'p1', status: 'error' }])
    expect(bodies[1]!.messages.at(-1)!.content).toContain('Error: Already on the last page')
  })

  it('一次回答可以翻比平常多輪；到上限就要模型直接回答', async () => {
    const r = reader(0, 100)
    const bodies: Body[] = []
    await sendChat(globalSlot('w1'), '一直往後翻', { host: hostWith([turn('p', { direction: 'next' })], bodies), target: openai, page: pageOf(r.nav) })
    expect(r.visited).toHaveLength(BOOK_TOOL_ROUNDS)
    expect(bodies).toHaveLength(BOOK_TOOL_ROUNDS + 1)
    expect(bodies.at(-1)!.tool_choice).toBe('none')
  })

  it('不是書：沒有翻頁的工具', async () => {
    const bodies: Body[] = []
    await sendChat(globalSlot('w1'), '問', { host: hostWith([sse({ content: '好' })], bodies), target: openai, page: async () => ({ id: 'n1', kind: 'note', title: '筆記', text: '內容', truncated: false }) })
    expect(bodies[0]!.tools).toBeUndefined()
    expect(bodies[0]!.messages[0]!.content).not.toContain('turn_page')
  })

  it('伺服器不接受工具：不帶工具、不提翻頁再問一次', async () => {
    const r = reader()
    const bodies: Body[] = []
    const host = {
      platform: 'desktop',
      aiStream: async (req: AiRequest, onChunk: (t: string) => void) => {
        const body = JSON.parse(req.body!) as Body
        bodies.push(body)
        if (body.tools) return { status: 400, body: JSON.stringify({ error: { message: 'tools are not supported' } }) }
        onChunk(sse({ content: '照常回答。' }))
        return { status: 200, body: '' }
      },
    } as unknown as Host
    await sendChat(globalSlot('w1'), '問', { host, target: openai, page: pageOf(r.nav) })
    expect(turns().at(-1)).toMatchObject({ status: 'done', content: '照常回答。' })
    expect(bodies[1]!.messages[0]!.content).not.toContain('turn_page')
  })
})
