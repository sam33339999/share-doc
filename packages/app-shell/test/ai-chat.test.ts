// AI 對話的留存（docs/ai-chat-spec.md）：ChatStore、什麼時候寫、中斷的回合、刪除和復原、永久刪除的清理。
import type { AiRequest, Host } from '@share-doc/host-api'
import { initI18n } from '@share-doc/i18n'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  attachOf, chatCount, chatImage, conversationsIn, currentChatId, deleteAllChats, deleteChat, deleteWorkspaceChats, globalSlot, historyOf, historyWithImages, loadChats, memoryChatStore,
  newChat, pageSlot, purgePageChats, quickSlot, QUICK_RESUME_MS, renameChat, selectChat, sendChat, setAttach, setChatStore, stopChat, titleOf, treeIsComplete,
  UNDO_MS, useAiChat, type ChatStore, type Conversation,
} from '../src/ai/chat'
import { systemPrompt } from '../src/ai/context'

const openai = { protocol: 'openai', baseUrl: 'http://localhost:11434/v1', model: 'llama3' } as const
const hostWith = (aiStream: Host['aiStream']) => ({ platform: 'desktop', aiStream }) as unknown as Host
const sse = (...texts: string[]) => texts.map((t) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`).join('') + 'data: [DONE]\n\n'
const ok = (...texts: string[]) => hostWith(async (_r, onChunk) => (onChunk(sse(...texts)), { status: 200, body: '' }))

/** 會記下每次 put 的存取（看什麼時候寫）。 */
function spyStore() {
  const inner = memoryChatStore()
  const puts: Conversation[] = []
  const store: ChatStore = { ...inner, put: async (c) => (puts.push(structuredClone(c)), inner.put(c)) }
  return { store, puts }
}

const conv = (over: Partial<Conversation> & { id: string }): Conversation => ({
  workspace: 'w1',
  scope: 'global',
  title: over.id,
  created: 1,
  updated: 1,
  turns: [{ id: 'u', role: 'user', content: 'q' }],
  ...over,
})

let store: ChatStore
let puts: Conversation[]
beforeEach(() => {
  ;({ store, puts } = spyStore())
  setChatStore(store)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('ChatStore（記憶體）', () => {
  it('依工作區、範圍、頁面查；deleteWhere 回傳刪了幾段；拿到的是複本', async () => {
    const s = memoryChatStore()
    await s.put(conv({ id: 'a' }))
    await s.put(conv({ id: 'b', scope: 'page', page: 'p1' }))
    await s.put(conv({ id: 'c', scope: 'page', page: 'p2' }))
    await s.put(conv({ id: 'd', workspace: 'w2' }))
    expect((await s.list({ workspace: 'w1' })).map((c) => c.id).sort()).toEqual(['a', 'b', 'c'])
    expect((await s.list({ workspace: 'w1', scope: 'page', page: 'p1' })).map((c) => c.id)).toEqual(['b'])
    expect((await s.list({ workspace: 'w1', scope: 'global' })).map((c) => c.id)).toEqual(['a'])
    expect(await s.list()).toHaveLength(4)
    const a = (await s.get('a'))!
    a.title = '改掉'
    expect((await s.get('a'))!.title).toBe('a')
    expect(await s.deleteWhere({ workspace: 'w1' })).toBe(3)
    expect((await s.list()).map((c) => c.id)).toEqual(['d'])
    await s.delete('d')
    expect(await s.get('d')).toBeUndefined()
  })
})

describe('送出和寫入', () => {
  it('空的對話不存；送出時寫一次（使用者的回合）、回答結束再寫一次；標題是第一個問題的前 40 個字', async () => {
    const slot = globalSlot('w1')
    await loadChats('w1')
    expect(currentChatId(useAiChat.getState(), slot)).toBeNull()
    expect(await sendChat(slot, '  ', { host: ok('x'), target: openai })).toBe(false)
    expect(puts).toHaveLength(0)

    const long = '一'.repeat(30) + '\n' + '二'.repeat(30)
    await sendChat(slot, long, { host: ok('第一', '次'), target: openai })
    expect(puts).toHaveLength(2)
    expect(puts[0]!.turns.map((t) => [t.role, t.content, t.status])).toEqual([['user', long, undefined], ['assistant', '', 'streaming']])
    expect(puts[1]!.turns.at(-1)).toMatchObject({ content: '第一次', status: 'done' })
    expect(puts[1]!.title).toBe('一'.repeat(30) + ' ' + '二'.repeat(9))
    expect(puts[1]).toMatchObject({ workspace: 'w1', scope: 'global', attach: false })
    const id = currentChatId(useAiChat.getState(), slot)!
    expect(id).toBe(puts[1]!.id)

    // 同一段接著問：歷史跟著送
    const seen: AiRequest[] = []
    await sendChat(slot, 'q2', { host: hostWith(async (req, onChunk) => (seen.push(req), onChunk(sse('好')), { status: 200, body: '' })), target: openai })
    expect(currentChatId(useAiChat.getState(), slot)).toBe(id)
    expect(JSON.parse(seen[0]!.body!).messages).toEqual([
      { role: 'system', content: systemPrompt(null) },
      { role: 'user', content: long },
      { role: 'assistant', content: '第一次' },
      { role: 'user', content: 'q2' },
    ])
    expect(await store.list()).toHaveLength(1)
    expect((await store.get(id))!.turns).toHaveLength(4)
    expect(titleOf('  a\n\nb  ')).toBe('a b')
  })

  it('失敗記在那一回合、不送；停止保留已經收到的；同一段一次只跑一個回答，不同段可以同時跑', async () => {
    const a = globalSlot('w1')
    const b = pageSlot('w1', 'p1')
    const seen: AiRequest[] = []
    const releases: (() => void)[] = []
    const host = hostWith(async (req, onChunk, signal) => {
      seen.push(req)
      if (seen.length === 1) return { status: 500, body: 'oops' }
      onChunk(sse('半'))
      await new Promise<void>((r) => {
        releases.push(r)
        signal?.addEventListener('abort', () => r())
      })
      return { status: 0, body: '已中止' }
    })
    await sendChat(a, 'q1', { host, target: openai })
    const id = currentChatId(useAiChat.getState(), a)!
    const turns = () => useAiChat.getState().convs[id]!.turns
    expect(turns().at(-1)).toMatchObject({ status: 'error', error: 'HTTP 500：oops', content: '' })

    const p = sendChat(a, 'q2', { host, target: openai })
    await vi.waitFor(() => expect(turns().at(-1)!.content).toBe('半'))
    expect(useAiChat.getState().busy[id]).toBe(true)
    expect(await sendChat(a, 'q3', { host, target: openai })).toBe(false)
    // 另一段對話可以同時跑
    const q = sendChat(b, 'other', { host, target: openai, page: () => ({ id: 'p1', kind: 'note', title: '週會', text: '內容', truncated: true }) })
    await vi.waitFor(() => expect(seen).toHaveLength(3))
    const other = currentChatId(useAiChat.getState(), b)!
    expect(useAiChat.getState().busy[other]).toBe(true)
    // 附上的頁面記在使用者的回合上
    expect(useAiChat.getState().convs[other]!.turns[0]!.attached).toEqual({ page: 'p1', title: '週會', kind: 'note', truncated: true })
    expect(JSON.parse(seen[2]!.body!).messages[0].content).toContain('<page>\n內容\n</page>')
    // 失敗的回合不送
    expect(JSON.parse(seen[1]!.body!).messages.map((m: { content: string }) => m.content).slice(1)).toEqual(['q1', 'q2'])

    stopChat(id)
    stopChat(other)
    await Promise.all([p, q])
    expect(turns().at(-1)).toMatchObject({ status: 'stopped', content: '半' })
    expect(useAiChat.getState().busy[id]).toBe(false)
    expect(historyOf(turns()).map((m) => m.content)).toEqual(['q1', 'q2', '半'])
    expect((await store.get(id))!.turns.at(-1)).toMatchObject({ status: 'stopped', content: '半' })
  })

  it('回答到一半 App 被關掉：下次讀到 streaming 的回合當成已停止，存下來的文字保留', async () => {
    await store.put(conv({ id: 'x', turns: [{ id: 'u', role: 'user', content: 'q' }, { id: 'a', role: 'assistant', content: '', status: 'streaming' }] }))
    await loadChats('w1')
    expect(useAiChat.getState().convs.x!.turns.at(-1)).toMatchObject({ status: 'stopped', content: '' })
    expect(currentChatId(useAiChat.getState(), globalSlot('w1'))).toBe('x')
  })
})

describe('圖片', () => {
  const img = (text: string) => ({ blob: new Blob([text], { type: 'image/png' }), mime: 'image/png', width: 4, height: 3 })
  const capture = () => {
    const bodies: { messages: { role: string; content: unknown }[] }[] = []
    const host = hostWith(async (r: AiRequest, onChunk) => (bodies.push(JSON.parse(r.body!)), onChunk(sse('好')), { status: 200, body: '' }))
    return { host, bodies }
  }

  it('回合上只記 ID 和尺寸，內容另外存；送給模型時轉成 base64，之後每一輪都重送', async () => {
    const { host, bodies } = capture()
    const slot = globalSlot('w1')
    expect(await sendChat(slot, '這是什麼', { host, target: openai, images: [img('abc')] })).toBe(true)
    const id = currentChatId(useAiChat.getState(), slot)!
    const [user] = useAiChat.getState().convs[id]!.turns
    expect(user!.images).toEqual([{ id: expect.any(String), mime: 'image/png', width: 4, height: 3 }])
    expect(puts.every((c) => !JSON.stringify(c).includes('YWJj'))).toBe(true)
    expect(await (await store.getImage(user!.images![0]!.id))!.text()).toBe('abc')
    const url = { type: 'image_url', image_url: { url: `data:image/png;base64,${btoa('abc')}` } }
    expect(bodies[0]!.messages.at(-1)).toEqual({ role: 'user', content: [url, { type: 'text', text: '這是什麼' }] })
    await sendChat(slot, '再說一次', { host, target: openai })
    expect(bodies[1]!.messages.filter((m) => m.role !== 'system')).toEqual([
      { role: 'user', content: [url, { type: 'text', text: '這是什麼' }] },
      { role: 'assistant', content: '好' },
      { role: 'user', content: '再說一次' },
    ])
  })

  it('只有圖片也可以送（標題用「圖片」）；沒有字也沒有圖片不送', async () => {
    initI18n()
    const { host, bodies } = capture()
    const slot = globalSlot('w1')
    expect(await sendChat(slot, '  ', { host, target: openai, images: [] })).toBe(false)
    expect(await sendChat(slot, '', { host, target: openai, images: [img('x')] })).toBe(true)
    const conv = useAiChat.getState().convs[currentChatId(useAiChat.getState(), slot)!]!
    expect(conv.title).toBe('圖片')
    expect(bodies[0]!.messages.at(-1)).toEqual({ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${btoa('x')}` } }] })
  })

  it('讀不到的圖片略過；只有圖片又讀不到的回合不送', async () => {
    const turns = [
      { id: 'a', role: 'user' as const, content: '', images: [{ id: 'gone', mime: 'image/png', width: 1, height: 1 }] },
      { id: 'b', role: 'assistant' as const, content: '看不到' },
      { id: 'c', role: 'user' as const, content: '那這張', images: [{ id: 'gone', mime: 'image/png', width: 1, height: 1 }, { id: 'ok', mime: 'image/jpeg', width: 1, height: 1 }] },
    ]
    const load = async (id: string) => (id === 'ok' ? new Blob(['j']) : undefined)
    expect(await historyWithImages(turns, load)).toEqual([
      { role: 'assistant', content: '看不到' },
      { role: 'user', content: '那這張', images: [{ mime: 'image/jpeg', data: btoa('j') }] },
    ])
  })

  it('刪掉對話（時間到）、刪除工作區的對話：圖片一起刪', async () => {
    vi.useFakeTimers()
    const { host } = capture()
    await sendChat(globalSlot('w1'), 'a', { host, target: openai, images: [img('1')] })
    await sendChat(globalSlot('w2'), 'b', { host, target: openai, images: [img('2')] })
    const ref = (ws: string) => useAiChat.getState().convs[currentChatId(useAiChat.getState(), globalSlot(ws))!]!.turns[0]!.images![0]!.id
    const [one, two] = [ref('w1'), ref('w2')]
    const undo = deleteChat(currentChatId(useAiChat.getState(), globalSlot('w1'))!)
    // 還能復原的時候圖片還在
    expect(await store.getImage(one)).toBeDefined()
    expect(undo()).toBe(true)
    deleteChat(currentChatId(useAiChat.getState(), globalSlot('w1'))!)
    await vi.advanceTimersByTimeAsync(UNDO_MS + 1)
    expect(await store.getImage(one)).toBeUndefined()
    expect(await store.getImage(two)).toBeDefined()
    await deleteWorkspaceChats('w2')
    expect(await store.getImage(two)).toBeUndefined()
    // 這個視窗剛送出的那份只是快取，換掉存取的地方後就沒有了
    setChatStore(store)
    expect(await chatImage(one)).toBeUndefined()
  })
})

describe('列表和位置', () => {
  it('照 updated 新到舊；預設顯示最近的那段；新對話（本來就空的不做事）；工作區各自一份', async () => {
    await store.put(conv({ id: 'old', updated: 1 }))
    await store.put(conv({ id: 'new', updated: 5 }))
    await store.put(conv({ id: 'p', scope: 'page', page: 'p1', updated: 9 }))
    await store.put(conv({ id: 'other', workspace: 'w2', updated: 10 }))
    await loadChats('w1')
    const s = () => useAiChat.getState()
    const slot = globalSlot('w1')
    expect(conversationsIn(s().convs, { workspace: 'w1', scope: 'global' }).map((c) => c.id)).toEqual(['new', 'old'])
    expect(currentChatId(s(), slot)).toBe('new')
    expect(currentChatId(s(), pageSlot('w1', 'p1'))).toBe('p')
    expect(currentChatId(s(), pageSlot('w1', 'p2'))).toBeNull()
    expect(s().convs.other).toBeUndefined()
    selectChat(slot, 'old')
    expect(currentChatId(s(), slot)).toBe('old')
    newChat(slot)
    expect(currentChatId(s(), slot)).toBeNull()
    newChat(slot)
    expect(currentChatId(s(), slot)).toBeNull()
    expect(conversationsIn(s().convs, { workspace: 'w1', scope: 'global' })).toHaveLength(2)
    renameChat('old', '  新的\n名字 ')
    await vi.waitFor(async () => expect((await store.get('old'))!.title).toBe('新的 名字'))
  })

  it('懸浮視窗：每次打開是新對話，2 分鐘內再打開回到剛剛那一段', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await store.put(conv({ id: 'g', updated: 3 }))
    await loadChats('w1')
    const slot = quickSlot('w1')
    const s = () => useAiChat.getState()
    s().setQuickOpen(true)
    expect(currentChatId(s(), slot)).toBeNull()
    selectChat(slot, 'g')
    s().setQuickOpen(false)
    vi.setSystemTime(Date.now() + QUICK_RESUME_MS - 1000)
    s().setQuickOpen(true)
    expect(currentChatId(s(), slot)).toBe('g')
    s().setQuickOpen(false)
    vi.setSystemTime(Date.now() + QUICK_RESUME_MS + 1000)
    s().setQuickOpen(true)
    expect(currentChatId(s(), slot)).toBeNull()
  })

  it('「附上目前頁面」：新對話記在位置上、送出後記在對話上；每段對話各自記住', async () => {
    const slot = globalSlot('w1')
    const s = () => useAiChat.getState()
    setAttach(slot, true)
    expect(attachOf(s(), slot)).toBe(true)
    await sendChat(slot, 'q', { host: ok('a'), target: openai })
    const id = currentChatId(s(), slot)!
    expect(s().convs[id]!.attach).toBe(true)
    newChat(slot)
    expect(attachOf(s(), slot)).toBe(false)
    selectChat(slot, id)
    expect(attachOf(s(), slot)).toBe(true)
    setAttach(slot, false)
    await vi.waitFor(async () => expect((await store.get(id))!.attach).toBe(false))
  })
})

describe('刪除', () => {
  it('馬上從列表消失，5 秒內可以復原；時間到才從儲存刪掉', async () => {
    vi.useFakeTimers()
    await store.put(conv({ id: 'a', updated: 2 }))
    await store.put(conv({ id: 'b', updated: 1 }))
    await loadChats('w1')
    const s = () => useAiChat.getState()
    const undo = deleteChat('a')
    expect(conversationsIn(s().convs, { workspace: 'w1' }).map((c) => c.id)).toEqual(['b'])
    expect(currentChatId(s(), globalSlot('w1'))).toBe('b')
    expect(await chatCount()).toBe(1)
    expect(undo()).toBe(true)
    expect(conversationsIn(s().convs, { workspace: 'w1' }).map((c) => c.id)).toEqual(['a', 'b'])

    deleteChat('a')
    await vi.advanceTimersByTimeAsync(UNDO_MS + 10)
    expect(await store.get('a')).toBeUndefined()
    // 別的視窗重讀也不會讀回來
    await loadChats('w1')
    expect(s().convs.a).toBeUndefined()
  })

  it('刪掉正在回答的對話：先停止回答', async () => {
    const slot = globalSlot('w1')
    const host = hostWith(async (_r, onChunk, signal) => {
      onChunk(sse('半'))
      await new Promise<void>((r) => signal?.addEventListener('abort', () => r()))
      return { status: 0, body: '已中止' }
    })
    const p = sendChat(slot, 'q', { host, target: openai })
    const id = currentChatId(useAiChat.getState(), slot)!
    await vi.waitFor(() => expect(useAiChat.getState().convs[id]!.turns.at(-1)!.content).toBe('半'))
    const undo = deleteChat(id)
    await p
    expect(useAiChat.getState().busy[id]).toBe(false)
    // 復原：回答已經停了
    undo()
    expect(useAiChat.getState().convs[id]!.turns.at(-1)).toMatchObject({ status: 'stopped', content: '半' })
  })

  it('刪除工作區的對話、刪除全部', async () => {
    await store.put(conv({ id: 'a' }))
    await store.put(conv({ id: 'b', workspace: 'w2' }))
    await store.put(conv({ id: 'c', workspace: 'w3' }))
    await loadChats('w1')
    expect(await deleteWorkspaceChats('w1')).toBe(1)
    expect(useAiChat.getState().convs.a).toBeUndefined()
    expect(await chatCount()).toBe(2)
    expect(await deleteAllChats()).toBe(2)
    expect(await chatCount()).toBe(0)
  })
})

describe('永久刪除的頁面', () => {
  it('頁面不在檔案樹裡（包括垃圾桶）：它的頁面對話刪掉；全域對話不動', async () => {
    await store.put(conv({ id: 'kept', scope: 'page', page: 'trashed' }))
    await store.put(conv({ id: 'gone', scope: 'page', page: 'purged' }))
    await store.put(conv({ id: 'global', turns: [{ id: 'u', role: 'user', content: 'q', attached: { page: 'purged', title: '週會', kind: 'note', truncated: false } }] }))
    await store.put(conv({ id: 'elsewhere', workspace: 'w2', scope: 'page', page: 'purged' }))
    await loadChats('w1')
    const tree = new Set(['trashed'])
    expect(await purgePageChats('w1', (id) => tree.has(id))).toBe(1)
    expect((await store.list()).map((c) => c.id).sort()).toEqual(['elsewhere', 'global', 'kept'])
    expect(useAiChat.getState().convs.gone).toBeUndefined()
    // 附過的頁面被刪：標記留著
    expect(useAiChat.getState().convs.global!.turns[0]!.attached!.title).toBe('週會')
  })

  it('什麼時候可以掃：沒同步的工作區可以；有同步要連上而且不是訪客', () => {
    expect(treeIsComplete(false, null)).toBe(true)
    expect(treeIsComplete(true, null)).toBe(false)
    expect(treeIsComplete(true, { state: 'connecting' })).toBe(false)
    expect(treeIsComplete(true, { state: 'offline' })).toBe(false)
    expect(treeIsComplete(true, { state: 'online', guest: true })).toBe(false)
    expect(treeIsComplete(true, { state: 'online' })).toBe(true)
  })
})
