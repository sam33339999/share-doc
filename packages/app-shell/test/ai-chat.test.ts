// AI 對話的留存（docs/ai-chat-spec.md）：ChatStore、什麼時候寫、中斷的回合、刪除和復原、永久刪除的清理。
import type { AiRequest, Host } from '@share-doc/host-api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  attachOf, chatCount, conversationsIn, currentChatId, deleteAllChats, deleteChat, deleteWorkspaceChats, globalSlot, historyOf, loadChats, memoryChatStore,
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
