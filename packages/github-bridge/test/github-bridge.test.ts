import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fetchSnapshot, gitBlobSha, parseRepo, pushSnapshot } from '../src/index'
import { startFakeGitHub, type FakeGitHub } from '../testing/fake-github'

let gh: FakeGitHub
beforeAll(async () => {
  gh = await startFakeGitHub()
})
afterAll(() => gh.close())

const enc = (s: string) => new TextEncoder().encode(s)
const manifest = (nodes: { kind: string; path: string; rows?: { path: string }[] }[]) => ({ path: '.share-doc/manifest.json', data: enc(JSON.stringify({ version: 1, nodes })) })
let n = 0
const newRepo = () => {
  const name = `me/notes-${n++}`
  gh.createRepo(name)
  return name
}

describe('github-bridge', () => {
  it('parseRepo 接受 owner/name 和網址', () => {
    expect(parseRepo('octocat/notes')).toEqual({ owner: 'octocat', name: 'notes' })
    expect(parseRepo(' https://github.com/octocat/notes.git ')).toEqual({ owner: 'octocat', name: 'notes' })
    expect(parseRepo('git@github.com:octocat/my.notes')).toEqual({ owner: 'octocat', name: 'my.notes' })
    expect(() => parseRepo('notes')).toThrow(/owner\/name/)
  })

  it('gitBlobSha 跟 git 一樣', async () => {
    // `printf 'hello\n' | git hash-object --stdin`
    expect(await gitBlobSha(enc('hello\n'))).toBe('ce013625030ba8dba906f756967f9e9ca394464a')
  })

  it('推送到空的 repo；內容一樣時不產生新 commit；只上傳有變的檔案', async () => {
    const repo = newRepo()
    const t = { repo, token: gh.token, api: gh.url }
    const files = [manifest([{ kind: 'note', path: 'a.md' }]), { path: 'a.md', data: enc('# A') }, { path: 'assets/x.png', data: new Uint8Array([1, 2, 3]) }]
    const r1 = await pushSnapshot(t, files, '第一次')
    expect(r1.changed).toBe(true)
    expect(r1.branch).toBe('main')
    expect(r1.url).toBe(`https://github.com/${repo}/commit/${r1.commit}`)
    expect(gh.files(repo)?.get('a.md')).toBe('# A')

    const r2 = await pushSnapshot(t, files, '沒變')
    expect(r2).toMatchObject({ changed: false, commit: r1.commit, uploaded: 0 })

    const r3 = await pushSnapshot(t, [files[0]!, { path: 'a.md', data: enc('# A2') }, files[2]!], '改了一個')
    expect(r3).toMatchObject({ changed: true, uploaded: 1, removed: 0 })
    expect(gh.files(repo)?.get('a.md')).toBe('# A2')
  })

  it('刪掉自己產生的舊檔案，但不動使用者在 GitHub 上加的檔案', async () => {
    const repo = newRepo()
    const t = { repo, token: gh.token, api: gh.url }
    await pushSnapshot(t, [manifest([{ kind: 'note', path: '舊名字.md' }, { kind: 'database', path: '任務', rows: [{ path: '列.md' }] }]), { path: '舊名字.md', data: enc('x') }, { path: '任務/_database.yaml', data: enc('y') }, { path: '任務/列.md', data: enc('z') }], 'v1')
    gh.commitFile(repo, 'README.md', '使用者自己寫的')
    gh.commitFile(repo, '.github/workflows/ci.yml', 'on: push')

    // 筆記改名、資料庫刪掉
    const r = await pushSnapshot(t, [manifest([{ kind: 'note', path: '新名字.md' }]), { path: '新名字.md', data: enc('x') }], 'v2')
    expect(r.removed).toBe(3) // 舊名字.md、任務/_database.yaml、任務/列.md
    const now = gh.files(repo)!
    expect([...now.keys()].sort()).toEqual(['.github/workflows/ci.yml', '.share-doc/manifest.json', 'README.md', '新名字.md'])
  })

  it('遠端被別人推了新 commit：還是快轉推上去（以遠端為 base）', async () => {
    const repo = newRepo()
    const t = { repo, token: gh.token, api: gh.url }
    await pushSnapshot(t, [manifest([]), { path: 'a.md', data: enc('1') }], 'v1')
    gh.commitFile(repo, 'notes.txt', '別人加的')
    const r = await pushSnapshot(t, [manifest([]), { path: 'a.md', data: enc('2') }], 'v2')
    expect(r.changed).toBe(true)
    expect(gh.files(repo)?.get('notes.txt')).toBe('別人加的')
    expect(gh.files(repo)?.get('a.md')).toBe('2')
  })

  it('指定新的分支', async () => {
    const repo = newRepo()
    const t = { repo, token: gh.token, api: gh.url }
    await pushSnapshot(t, [manifest([]), { path: 'a.md', data: enc('main') }], 'v1')
    const r = await pushSnapshot({ ...t, branch: 'backup' }, [manifest([]), { path: 'b.md', data: enc('backup') }], 'v1')
    expect(r).toMatchObject({ changed: true, branch: 'backup' })
    expect(gh.files(repo, 'backup')?.get('b.md')).toBe('backup')
    expect(gh.files(repo, 'main')?.get('a.md')).toBe('main')
  })

  it('下載分支的所有檔案；私人 repo 沒有 token 時找不到；token 錯誤有清楚的訊息', async () => {
    const repo = newRepo()
    const t = { repo, token: gh.token, api: gh.url }
    await pushSnapshot(t, [manifest([]), { path: '資料夾/筆記.md', data: enc('內容 ✅') }, { path: 'assets/a.bin', data: new Uint8Array([0, 255, 7]) }], 'v1')
    const snap = await fetchSnapshot(t)
    const byPath = new Map(snap.files.map((f) => [f.path, f.data]))
    expect(new TextDecoder().decode(byPath.get('資料夾/筆記.md'))).toBe('內容 ✅')
    expect([...byPath.get('assets/a.bin')!]).toEqual([0, 255, 7])
    await expect(fetchSnapshot({ repo, api: gh.url })).rejects.toThrow(/找不到/)
    await expect(fetchSnapshot({ repo, api: gh.url, token: 'wrong' })).rejects.toThrow(/token/)
    await expect(pushSnapshot({ repo, api: gh.url }, [], 'x')).rejects.toThrow(/token/)
  })
})
