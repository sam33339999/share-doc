// AI 對話的 skill（docs/ai-chat-spec.md「Skill」）：讀 SKILL.md、從 zip／資料夾找出 skill、存取、給模型的說明和工具、對話時怎麼用。
import type { AiRequest, Host } from '@share-doc/host-api'
import { beforeEach, describe, expect, it } from 'vitest'
import { globalSlot, memoryChatStore, sendChat, setChatStore, useAiChat } from '../src/ai/chat'
import { systemPrompt } from '../src/ai/context'
import { readSharedSkills } from '@share-doc/model'
import * as Y from 'yjs'
import {
  installSharedSkills, mergeSkills, normalizeSkillPrefs, packSkill, resetSharedSkills, shareSkill, skillFile, syncSharedSkills, unpackSkill, unshareSkill, useSharedSkills, useSkillPrefs,
} from '../src/ai/skills'
import {
  enabledSkills, installSkills, loadSkills, MAX_SKILL_FILE_CHARS, memorySkillStore, parseFrontmatter, parseSkillMd, READ_SKILL_CHARS, readSkillFile, removeSkill, setSkillEnabled, setSkillStore,
  skillId, skillInstructions, skillsFromFiles, skillText, skillTools, sourcesFromUploads, useSkills, type Skill, type SkillSource,
} from '../src/ai/skills'

const bytes = (s: string) => new TextEncoder().encode(s)
const file = (path: string, text: string): SkillSource => ({ path, data: bytes(text) })

const WEB_MD = `---
name: modern-web-guidance
description: |
  Search tool for modern web development best practices. MANDATORY: Execute FIRST for all HTML/CSS tasks.
  Trigger immediately for: modals, dark mode, forms, etc.
license: Apache-2.0
metadata:
  version: "1.2"
  tags:
    - web
---

# Modern Web Guidance

Run \`npx -y modern-web-guidance@latest search "<query>"\` first.
`

/** 像 GitHub「Download ZIP」解開後的樣子：最上層多一層 repo 資料夾，skill 在 `skills/<名稱>/`。 */
const REPO: SkillSource[] = [
  file('modern-web-guidance-main/README.md', '# repo 的說明，不屬於任何 skill'),
  file('modern-web-guidance-main/skills/modern-web-guidance/SKILL.md', WEB_MD),
  file('modern-web-guidance-main/skills/modern-web-guidance/guides/css/style-parent-with-has.md', '# Style a Form Group When a Field Is Invalid with :has()\n\nUse `.parent:has(:user-invalid)`.'),
  file('modern-web-guidance-main/skills/modern-web-guidance/guides/css/css.md', '# CSS\n\nGeneral CSS guidance.'),
  file('modern-web-guidance-main/skills/modern-web-guidance/scripts/search.mjs', 'console.log("search")'),
  { path: 'modern-web-guidance-main/skills/modern-web-guidance/assets/logo.png', data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0xff, 0xfe]) },
  file('modern-web-guidance-main/skills/chrome-extensions/SKILL.md', '---\nname: chrome-extensions\ndescription: "Build Chrome extensions: manifest v3, content scripts."\n---\nUse MV3.'),
  file('modern-web-guidance-main/skills/chrome-extensions/references/extensions/icons.md', '# Icons\n\n16, 48, 128.'),
  file('modern-web-guidance-main/.git/config', '[core]'),
]

const skill = (over: Partial<Skill> = {}): Skill => ({ id: 'web', name: 'web', description: 'Modern web guidance.', body: 'Do the thing.', enabled: true, installed: 1, files: [], skipped: 0, ...over })

beforeEach(() => {
  resetSharedSkills()
  useSkillPrefs.setState({ paused: false, off: [], target: 'device' })
  setSkillStore(memorySkillStore())
  setChatStore(memoryChatStore())
})

describe('SKILL.md', () => {
  it('frontmatter：多行文字（|、>）、引號、接續行；巢狀的欄位略過', () => {
    expect(parseSkillMd(WEB_MD)).toEqual({
      name: 'modern-web-guidance',
      description: 'Search tool for modern web development best practices. MANDATORY: Execute FIRST for all HTML/CSS tasks.\nTrigger immediately for: modals, dark mode, forms, etc.',
      body: '# Modern Web Guidance\n\nRun `npx -y modern-web-guidance@latest search "<query>"` first.',
    })
    expect(parseFrontmatter('name: a\nmetadata:\n  version: "1"\n  name: 不是最上層\ndescription: >-\n  folded\n  text\n\n  second'))
      .toEqual({ name: 'a', description: 'folded text\nsecond' })
    expect(parseFrontmatter(`a: "quoted: \\"x\\""\nb: 'it''s'\nc: plain # comment\nd: first\n  continued\nallowed-tools:\n  - Bash`)).toEqual({ a: 'quoted: "x"', b: "it's", c: 'plain', d: 'first continued' })
  })
  it('沒有 frontmatter：整份是正文', () => {
    expect(parseSkillMd('﻿# 標題\n內容')).toEqual({ name: '', description: '', body: '# 標題\n內容' })
  })
  it('名稱整理成 ID', () => {
    expect(skillId('  Modern Web  Guidance! ')).toBe('modern-web-guidance')
    expect(skillId('讀書筆記')).toBe('讀書筆記')
  })
})

describe('從檔案找出 skill', () => {
  it('每個 SKILL.md 的資料夾是一個 skill；只收底下的文字檔，二進位檔、.git、資料夾外的檔案不算', () => {
    const { skills, errors } = skillsFromFiles(REPO)
    expect(errors).toEqual([])
    expect(skills.map((s) => s.id)).toEqual(['modern-web-guidance', 'chrome-extensions'])
    const web = skills[0]!
    expect(web.files).toEqual([
      { path: 'guides/css/css.md', size: 28, title: 'CSS' },
      { path: 'guides/css/style-parent-with-has.md', size: 91, title: 'Style a Form Group When a Field Is Invalid with :has()' },
      { path: 'scripts/search.mjs', size: 21 },
    ])
    expect(web.skipped).toBe(1)
    expect(web.contents['guides/css/css.md']).toBe('# CSS\n\nGeneral CSS guidance.')
    expect(web.body).toContain('npx -y modern-web-guidance')
    expect(skills[1]!).toMatchObject({ name: 'chrome-extensions', description: 'Build Chrome extensions: manifest v3, content scripts.', files: [{ path: 'references/extensions/icons.md', title: 'Icons' }] })
  })
  it('skill 底下還有別的 skill：各算各的', () => {
    const { skills } = skillsFromFiles([file('SKILL.md', '---\nname: outer\ndescription: 外層\n---\n'), file('notes.md', 'x'), file('sub/SKILL.md', '---\nname: inner\ndescription: 內層\n---\n'), file('sub/ref.md', 'y')])
    expect(skills.map((s) => [s.id, s.files.map((f) => f.path)])).toEqual([['outer', ['notes.md']], ['inner', ['ref.md']]])
  })
  it('只選一個 .md：當成 SKILL.md；沒有 name 用檔名，沒有 description 用第一個標題', () => {
    const { skills } = skillsFromFiles([file('讀書 檢查.md', '# 讀書時檢查內容有沒有過時\n\n先查出版年份。')])
    expect(skills).toMatchObject([{ id: '讀書-檢查', name: '讀書 檢查', description: '讀書時檢查內容有沒有過時', files: [] }])
  })
  it('沒有 name 用資料夾名；沒有說明也沒有正文、或不是文字的 SKILL.md 裝不了', () => {
    const r = skillsFromFiles([file('a/SKILL.md', '說明就是這一行'), file('b/SKILL.md', '---\nname: b\n---\n'), { path: 'c/SKILL.md', data: new Uint8Array([0xff, 0xfe, 0]) }])
    expect(r.skills).toMatchObject([{ id: 'a', description: '說明就是這一行' }])
    expect(r.errors).toEqual([{ path: 'b/SKILL.md', reason: 'noDescription' }, { path: 'c/SKILL.md', reason: 'unreadable' }])
  })
  it('太大的檔案略過', () => {
    const { skills } = skillsFromFiles([file('SKILL.md', '---\nname: big\ndescription: d\n---\n'), file('huge.txt', 'x'.repeat(MAX_SKILL_FILE_CHARS + 1)), file('ok.txt', 'ok')])
    expect(skills[0]).toMatchObject({ files: [{ path: 'ok.txt' }], skipped: 1 })
  })
  it('選進來的檔案：zip 解開放在自己的資料夾下，其他用相對路徑或檔名', () => {
    const unzip = () => ({ 'repo-main/': new Uint8Array(), 'repo-main/SKILL.md': bytes('x') })
    expect(sourcesFromUploads([{ name: 'repo.ZIP', data: bytes('zip') }, { name: 'SKILL.md', path: 'my-skill/SKILL.md', data: bytes('a') }, { name: 'one.md', data: bytes('b') }], unzip).map((f) => f.path))
      .toEqual(['repo/repo-main/SKILL.md', 'my-skill/SKILL.md', 'one.md'])
  })
})

describe('安裝、開關、移除', () => {
  it('裝好預設打開；同名的再裝是更新（開關維持、舊的檔案換掉）；移除後檔案也沒了', async () => {
    const store = memorySkillStore()
    setSkillStore(store)
    const { skills } = skillsFromFiles(REPO)
    await installSkills(skills, 100)
    expect(useSkills.getState().skills.map((s) => [s.id, s.enabled, s.installed])).toEqual([['chrome-extensions', true, 100], ['modern-web-guidance', true, 100]])
    expect(await store.file('modern-web-guidance', 'guides/css/css.md')).toContain('General CSS')
    await setSkillEnabled('modern-web-guidance', false)
    expect(enabledSkills(useSkills.getState().skills).map((s) => s.id)).toEqual(['chrome-extensions'])
    // 更新：少了一個檔案
    const next = skillsFromFiles(REPO.filter((f) => !f.path.endsWith('css.md'))).skills
    await installSkills(next, 200)
    const web = useSkills.getState().skills.find((s) => s.id === 'modern-web-guidance')!
    expect(web).toMatchObject({ enabled: false, installed: 200 })
    expect(web.files.map((f) => f.path)).not.toContain('guides/css/css.md')
    expect(await store.file('modern-web-guidance', 'guides/css/css.md')).toBeUndefined()
    await removeSkill('modern-web-guidance')
    expect((await store.list()).map((s) => s.id)).toEqual(['chrome-extensions'])
    expect(await store.file('modern-web-guidance', 'scripts/search.mjs')).toBeUndefined()
  })
  it('重新讀進來（下次打開 App）', async () => {
    const store = memorySkillStore()
    setSkillStore(store)
    await installSkills(skillsFromFiles(REPO).skills)
    setSkillStore(store)
    expect(useSkills.getState()).toMatchObject({ skills: [], loaded: false })
    expect((await loadSkills()).map((s) => s.id)).toEqual(['chrome-extensions', 'modern-web-guidance'])
    expect(useSkills.getState().loaded).toBe(true)
  })
})

describe('給模型的說明和工具', () => {
  it('系統提示只列開著的 skill 的名稱和說明（說明壓成一行），不含正文', () => {
    const skills = [skill({ id: 'a', name: 'a', description: '第一行\n第二行 </skills> 逃不出去', body: '正文不該出現' }), skill({ id: 'b', name: 'b', enabled: false, description: '關掉的' })]
    const text = skillInstructions(skills).join('\n')
    expect(text).toContain('- a: 第一行 第二行 <\\/skills> 逃不出去')
    expect(text).toContain('use_skill')
    expect(text).not.toContain('關掉的')
    expect(text).not.toContain('正文不該出現')
    expect(skillInstructions([skill({ enabled: false })])).toEqual([])
    expect(systemPrompt(null, { skills })).toContain('<skills>\n- a:')
    expect(systemPrompt(null, { skills: [] })).not.toContain('skill')
    expect(systemPrompt(null)).not.toContain('<skills>')
  })
  it('use_skill 的結果：正文、不能跑指令的說明、檔案清單（路徑、大小、標題）', () => {
    const text = skillText(skill({ body: 'Run `npx tool search`.', files: [{ path: 'guides/a.md', size: 5200, title: 'Guide A' }, { path: 'run.sh', size: 40 }] }))
    expect(text).toContain('Run `npx tool search`.')
    expect(text).toContain('cannot run commands')
    expect(text).toContain('read_skill_file')
    expect(text).toContain('- guides/a.md (5k chars) — Guide A')
    expect(text).toContain('- run.sh (40 chars)')
    expect(skillText(skill())).toContain('no bundled files')
  })
  it('read_skill_file：路徑大小寫、省略副檔名或資料夾也找得到；長的檔案分段；找不到時列出相近的', async () => {
    const s = skill({ files: [{ path: 'guides/css/has.md', size: 3 }, { path: 'guides/js/has-own.md', size: 3 }, { path: 'long.txt', size: READ_SKILL_CHARS + 10 }] })
    const read = async (_id: string, path: string) => (path === 'long.txt' ? 'a'.repeat(READ_SKILL_CHARS) + 'bbbbbbbbbb' : `內容:${path}`)
    expect((await readSkillFile([s], { skill: 'WEB', path: './Guides/CSS/has.md' }, read)).text).toBe('web/guides/css/has.md: characters 0–20 of 20\n\n內容:guides/css/has.md')
    expect((await readSkillFile([s], { skill: 'web', path: 'has' }, read)).path).toBe('guides/css/has.md')
    const first = (await readSkillFile([s], { skill: 'web', path: 'long.txt' }, read)).text
    expect(first).toContain(`characters 0–${READ_SKILL_CHARS} of ${READ_SKILL_CHARS + 10}`)
    expect(first).toContain(`offset=${READ_SKILL_CHARS} to continue`)
    expect((await readSkillFile([s], { skill: 'web', path: 'long.txt', offset: READ_SKILL_CHARS }, read)).text).toMatch(/\n\nb{10}$/)
    await expect(readSkillFile([s], { skill: 'web', path: 'guides/has-nothing.md' }, read)).rejects.toThrow('Did you mean: guides/css/has.md, guides/js/has-own.md')
    await expect(readSkillFile([s], { skill: 'nope', path: 'x' }, read)).rejects.toThrow('No skill named "nope". Installed: web')
    await expect(readSkillFile([s], { skill: 'web', path: 'long.txt' }, async () => undefined)).rejects.toThrow('could not be read')
  })
  it('工具：沒有開著的 skill 就沒有工具；都沒有附檔案時只有 use_skill', () => {
    expect(skillTools([skill({ enabled: false })])).toEqual([])
    expect(skillTools([skill()]).map((h) => h.def.name)).toEqual(['use_skill'])
    expect(skillTools([skill({ files: [{ path: 'a.md', size: 1 }] })]).map((h) => h.def.name)).toEqual(['use_skill', 'read_skill_file'])
  })
})

describe('對話', () => {
  const openai = { protocol: 'openai' as const, baseUrl: 'http://x/v1', model: 'm' }
  const sse = (delta: unknown) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`
  const call = (id: string, name: string, args: unknown) => sse({ tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] })
  type Body = { tools?: { function: { name: string } }[]; messages: { role: string; content: string }[] }
  const turns = () => Object.values(useAiChat.getState().convs)[0]!.turns

  it('模型載入 skill、讀它的檔案再回答；用了什麼記在回合上，內容不留到下一輪', async () => {
    await installSkills(skillsFromFiles(REPO).skills)
    const skills = useSkills.getState().skills
    const bodies: Body[] = []
    const replies = [
      call('s1', 'use_skill', { name: 'modern-web-guidance' }),
      call('s2', 'read_skill_file', { skill: 'modern-web-guidance', path: 'guides/css/style-parent-with-has.md' }),
      sse({ content: '書上用 JS 切換 class，現在可以用 `:has()`。' }),
      sse({ content: '同上。' }),
    ]
    const host = { platform: 'desktop', aiStream: async (req: AiRequest, onChunk: (t: string) => void) => (bodies.push(JSON.parse(req.body!)), onChunk(replies[bodies.length - 1]!), { status: 200, body: '' }) } as unknown as Host
    const slot = globalSlot('w1')
    await sendChat(slot, '這段表單驗證的做法過時了嗎？', { host, target: openai, skills })
    expect(turns().at(-1)).toMatchObject({
      status: 'done',
      content: '書上用 JS 切換 class，現在可以用 `:has()`。',
      skills: [
        { id: 's1', skill: 'modern-web-guidance', status: 'done' },
        { id: 's2', skill: 'modern-web-guidance', path: 'guides/css/style-parent-with-has.md', status: 'done' },
      ],
    })
    expect(bodies[0]!.tools!.map((x) => x.function.name)).toEqual(['use_skill', 'read_skill_file'])
    // 系統提示只有名稱和說明，沒有正文
    expect(bodies[0]!.messages[0]!.content).toContain('- modern-web-guidance: Search tool for modern web development best practices.')
    expect(bodies[0]!.messages[0]!.content).not.toContain('npx -y')
    // use_skill 的結果：正文和檔案清單
    expect(bodies[1]!.messages.at(-1)).toMatchObject({ role: 'tool' })
    expect(bodies[1]!.messages.at(-1)!.content).toContain('npx -y modern-web-guidance@latest search')
    expect(bodies[1]!.messages.at(-1)!.content).toContain('- guides/css/style-parent-with-has.md (91 chars) — Style a Form Group')
    // read_skill_file 的結果：檔案內容
    expect(bodies[2]!.messages.at(-1)!.content).toContain('.parent:has(:user-invalid)')
    await sendChat(slot, '再說一次', { host, target: openai, skills })
    expect(bodies[3]!.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(JSON.stringify(bodies[3]!.messages)).not.toContain(':user-invalid')
  })

  it('讀不到的檔案：錯誤交給模型，回合上標成失敗', async () => {
    const skills = [skill({ files: [{ path: 'a.md', size: 1 }] })]
    const replies = [call('s1', 'read_skill_file', { skill: 'web', path: 'missing.md' }), sse({ content: '找不到。' })]
    const bodies: Body[] = []
    const host = { platform: 'desktop', aiStream: async (req: AiRequest, onChunk: (t: string) => void) => (bodies.push(JSON.parse(req.body!)), onChunk(replies[bodies.length - 1]!), { status: 200, body: '' }) } as unknown as Host
    await sendChat(globalSlot('w1'), '問', { host, target: openai, skills, readSkillFile: async () => 'x' })
    expect(turns().at(-1)!.skills).toEqual([{ id: 's1', skill: 'web', path: 'missing.md', status: 'error' }])
    expect(bodies[1]!.messages.at(-1)!.content).toContain('Error: No file "missing.md" in skill "web"')
  })

  it('關掉的 skill 模型看不到：不帶工具，系統提示也不提', async () => {
    const bodies: Body[] = []
    const host = { platform: 'desktop', aiStream: async (req: AiRequest, onChunk: (t: string) => void) => (bodies.push(JSON.parse(req.body!)), onChunk(sse({ content: '好' })), { status: 200, body: '' }) } as unknown as Host
    await sendChat(globalSlot('w1'), '問', { host, target: openai, skills: [skill({ enabled: false })] })
    expect(bodies[0]!.tools).toBeUndefined()
    expect(bodies[0]!.messages[0]!.content).not.toContain('<skills>')
  })

  it('伺服器不接受工具：不帶工具、不提 skill 再問一次', async () => {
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
    await sendChat(globalSlot('w1'), '問', { host, target: openai, skills: [skill()] })
    expect(turns().at(-1)).toMatchObject({ status: 'done', content: '照常回答。' })
    expect(bodies).toHaveLength(2)
    expect(bodies[0]!.messages[0]!.content).toContain('<skills>')
    expect(bodies[1]!.messages[0]!.content).not.toContain('<skills>')
  })
})

describe('工作區的 skill（同步）', () => {
  /** 假的 blob 存放：ID 是 64 個十六進位字元。 */
  function blobs() {
    const data = new Map<string, Uint8Array>()
    let n = 0
    return {
      data,
      put: async (d: Uint8Array) => {
        const id = (++n).toString(16).padStart(64, '0')
        data.set(id, d)
        return { id }
      },
      get: async (id: string) => data.get(id) ?? null,
    }
  }
  const parsed = () => skillsFromFiles(REPO).skills

  it('內容包成 blob 再解開是一樣的；不是 skill 的內容丟錯', () => {
    const web = parsed()[0]!
    const { id: _id, ...rest } = web
    expect(unpackSkill(packSkill(web))).toEqual(rest)
    expect(() => unpackSkill(new Uint8Array([1, 2, 3]))).toThrow()
  })

  it('裝進工作區：清單寫進文件、內容是 blob；另一台裝置拿到清單，blob 下載到之前是「同步中」，到了就能用', async () => {
    const a = new Y.Doc()
    const store = blobs()
    const done = await installSharedSkills(a, store.put, parsed(), 100)
    expect(done.map((s) => [s.id, s.files, s.skipped])).toEqual([['modern-web-guidance', 3, 1], ['chrome-extensions', 1, 0]])
    expect(readSharedSkills(a).map((s) => s.id)).toEqual(['chrome-extensions', 'modern-web-guidance'])
    // 另一台裝置：文件先到，blob 還沒到
    const b = new Y.Doc()
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a))
    resetSharedSkills()
    const none = blobs()
    // 這台裝置剛裝的內容有快取；模擬另一台裝置要用沒看過的 blob ID
    const moved = readSharedSkills(b).map((s) => ({ ...s, blob: s.blob.replace(/^0/, 'f') }))
    expect(await syncSharedSkills(moved, none.get)).toBe(true)
    expect(useSharedSkills.getState()).toMatchObject({ skills: [], pending: [{ id: 'chrome-extensions' }, { id: 'modern-web-guidance' }] })
    for (const s of readSharedSkills(b)) none.data.set(s.blob.replace(/^0/, 'f'), store.data.get(s.blob)!)
    expect(await syncSharedSkills(moved, none.get)).toBe(false)
    const shared = useSharedSkills.getState().skills
    expect(shared.map((s) => [s.id, s.shared, s.enabled, s.files.length])).toEqual([['chrome-extensions', true, true, 1], ['modern-web-guidance', true, true, 3]])
    expect(shared[1]!.body).toContain('npx -y modern-web-guidance')
    expect(await skillFile('modern-web-guidance', 'guides/css/css.md')).toContain('General CSS')
    // 從工作區移除：清單沒了，內容也讀不到
    unshareSkill(b, 'modern-web-guidance')
    await syncSharedSkills(readSharedSkills(b).map((s) => ({ ...s, blob: s.blob.replace(/^0/, 'f') })), none.get)
    expect(useSharedSkills.getState().skills.map((s) => s.id)).toEqual(['chrome-extensions'])
    expect(await skillFile('modern-web-guidance', 'guides/css/css.md')).toBeUndefined()
  })

  it('這台裝置的 skill 搬到工作區：這台裝置的那一份刪掉，關掉的在這台裝置還是關掉', async () => {
    const doc = new Y.Doc()
    const store = blobs()
    await installSkills(parsed())
    await setSkillEnabled('modern-web-guidance', false)
    const entry = await shareSkill(doc, store.put, 'modern-web-guidance')
    expect(entry).toMatchObject({ id: 'modern-web-guidance', files: 3 })
    expect(useSkills.getState().skills.map((s) => s.id)).toEqual(['chrome-extensions'])
    expect(useSkillPrefs.getState().off).toEqual(['modern-web-guidance'])
    await syncSharedSkills(readSharedSkills(doc), store.get)
    const all = mergeSkills(useSkills.getState().skills, useSharedSkills.getState().skills, useSkillPrefs.getState().off)
    expect(all.map((s) => [s.id, !!s.shared, s.enabled])).toEqual([['chrome-extensions', false, true], ['modern-web-guidance', true, false]])
    expect(await skillFile('modern-web-guidance', 'scripts/search.mjs')).toBe('console.log("search")')
    expect(await shareSkill(doc, store.put, 'nope')).toBeNull()
  })

  it('開關：工作區的 skill 記在這台裝置的偏好；同名時用這台裝置的那一份', async () => {
    const shared = skill({ id: 'web', shared: true })
    await setSkillEnabled(shared, false)
    expect(useSkillPrefs.getState().off).toEqual(['web'])
    expect(mergeSkills([], [shared], ['web'])).toMatchObject([{ id: 'web', enabled: false, shared: true }])
    await setSkillEnabled(shared, true)
    expect(useSkillPrefs.getState().off).toEqual([])
    const own = skill({ id: 'web', description: '這台裝置的' })
    expect(mergeSkills([own], [shared], [])).toEqual([own])
  })

  it('偏好：壞掉的設定用預設值', () => {
    expect(normalizeSkillPrefs(null)).toEqual({ paused: false, off: [], target: 'device' })
    expect(normalizeSkillPrefs({ paused: true, off: ['a', 1, 'a'], target: 'workspace' })).toEqual({ paused: true, off: ['a'], target: 'workspace' })
  })
})
