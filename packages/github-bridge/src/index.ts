// GitHub Bridge v1：單向匯出（把匯出的檔案推成一個 commit）、手動匯入（下載某個分支的檔案）。
//
// 用 GitHub REST API 的 Git Data API（blobs / trees / commits / refs），不用 git 執行檔：
// - 桌面版（Electron main process）和 Web 版（瀏覽器，api.github.com 支援 CORS）用同一份程式碼
// - gix 目前沒有 push；REST API 也不用在本機留一份 clone
//
// 推送時只動「我們產生的檔案」：上一次推送的 .share-doc/manifest.json 列出的路徑、assets/、.share-doc/。
// 使用者在 GitHub 上自己加的檔案（README、.github/…）不會被刪。
import type { ExportedFile, GitHubConfig, GitHubLink, GitHubPushResult, GitHubSettings } from '@share-doc/host-api'

export const GITHUB_API = 'https://api.github.com'
const MANIFEST = '.share-doc/manifest.json'
/** GitHub blob API 的上限是 100MB；太大的檔案不推。 */
const MAX_BLOB = 50 * 1024 * 1024

export interface GitHubTarget {
  /** owner/name，或 https://github.com/owner/name */
  repo: string
  /** 沒給就用 repo 的預設分支。 */
  branch?: string
  token?: string
  /** 測試時換成假的伺服器。 */
  api?: string
  fetch?: typeof fetch
}

export interface PushResult {
  /** false：內容跟遠端一樣，沒有新的 commit。 */
  changed: boolean
  commit: string
  branch: string
  /** commit 的網頁位址。 */
  url: string
  uploaded: number
  removed: number
}

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** 「owner/name」或 GitHub 網址 → { owner, name }。 */
export function parseRepo(input: string): { owner: string; name: string } {
  const s = input.trim().replace(/\.git$/, '').replace(/\/+$/, '')
  const m = /^(?:https?:\/\/github\.com\/|git@github\.com:)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(s)
  if (!m) throw new Error('Repo 要寫成 owner/name（例如 octocat/notes）')
  return { owner: m[1]!, name: m[2]! }
}

// ── 編碼 ──

export function toBase64(data: Uint8Array): string {
  let s = ''
  for (let i = 0; i < data.length; i += 0x8000) s += String.fromCharCode(...data.subarray(i, i + 0x8000))
  return btoa(s)
}

export function fromBase64(b64: string): Uint8Array {
  const s = atob(b64.replace(/\s/g, ''))
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
  return out
}

/** git 的 blob ID：sha1("blob <長度>\0" + 內容)。內容一樣就不用重新上傳。 */
export async function gitBlobSha(data: Uint8Array): Promise<string> {
  const head = new TextEncoder().encode(`blob ${data.length}\0`)
  const buf = new Uint8Array(head.length + data.length)
  buf.set(head)
  buf.set(data, head.length)
  const d = await crypto.subtle.digest('SHA-1', buf)
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

// ── API ──

interface TreeEntry {
  path: string
  mode: string
  type: 'blob' | 'tree' | 'commit'
  sha: string
  size?: number
}

class Api {
  readonly base: string
  readonly owner: string
  readonly name: string
  private readonly f: typeof fetch

  constructor(private readonly t: GitHubTarget) {
    const { owner, name } = parseRepo(t.repo)
    this.owner = owner
    this.name = name
    this.base = (t.api ?? GITHUB_API).replace(/\/+$/, '')
    this.f = t.fetch ?? ((...a) => fetch(...a))
  }

  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }
    if (this.t.token) headers.Authorization = `Bearer ${this.t.token}`
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const res = await this.f(`${this.base}/repos/${this.owner}/${this.name}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    const json = text ? (JSON.parse(text) as unknown) : null
    if (!res.ok) {
      const msg = (json as { message?: string } | null)?.message ?? res.statusText
      throw new GitHubError(res.status, explain(res.status, msg))
    }
    return json as T
  }
}

function explain(status: number, msg: string) {
  if (status === 401) return 'GitHub 拒絕了 token（過期或打錯了）'
  if (status === 403 && /rate limit/i.test(msg)) return 'GitHub API 呼叫次數用完了，請稍後再試（或設定 token）'
  if (status === 403) return `沒有權限：${msg}（token 需要這個 repo 的 Contents 讀寫權限）`
  if (status === 404) return '找不到這個 repo 或分支（私人 repo 需要 token）'
  return `GitHub：${msg}`
}

const EMPTY_REPO = 409

async function headCommit(api: Api, branch: string): Promise<string | null> {
  try {
    const ref = await api.call<{ object: { sha: string } }>('GET', `/git/ref/heads/${encodeURIComponent(branch)}`)
    return ref.object.sha
  } catch (e) {
    if (e instanceof GitHubError && (e.status === 404 || e.status === EMPTY_REPO)) return null
    throw e
  }
}

async function readTree(api: Api, commit: string): Promise<{ tree: string; entries: TreeEntry[] }> {
  const c = await api.call<{ tree: { sha: string } }>('GET', `/git/commits/${commit}`)
  const t = await api.call<{ tree: TreeEntry[]; truncated: boolean }>('GET', `/git/trees/${c.tree.sha}?recursive=1`)
  if (t.truncated) throw new Error('repo 的檔案太多，GitHub 沒有回傳完整的清單')
  return { tree: c.tree.sha, entries: t.tree.filter((e) => e.type === 'blob') }
}

/** 要用的分支：有指定就用指定的，否則用 repo 的預設分支（同時確認 repo 存在、有權限讀）。 */
async function resolveBranch(api: Api, branch?: string): Promise<{ branch: string }> {
  const info = await api.call<{ default_branch?: string }>('GET', '')
  return { branch: branch?.trim() || info.default_branch || 'main' }
}

/** 上一次推送的 manifest 列出的路徑（判斷哪些遠端檔案是我們產生的）。 */
function ownedPaths(manifest: Uint8Array | null): Set<string> {
  const out = new Set<string>()
  if (!manifest) return out
  try {
    const m = JSON.parse(new TextDecoder().decode(manifest)) as { nodes?: { kind?: string; path?: string; rows?: { path?: string }[] }[] }
    for (const n of m.nodes ?? []) {
      if (!n.path) continue
      out.add(n.path)
      if (n.kind === 'database') out.add(`${n.path}/_database.yaml`)
      // 資料列的 path 是相對於資料庫資料夾的
      for (const r of n.rows ?? []) if (r.path) out.add(`${n.path}/${r.path}`)
    }
  } catch {
    /* 壞掉的 manifest：只用 assets/、.share-doc/ 的規則 */
  }
  return out
}

const isOurs = (path: string, owned: Set<string>) => owned.has(path) || path.startsWith('assets/') || path.startsWith('.share-doc/')

/**
 * 把匯出的檔案推成一個 commit（快轉；遠端被別人改過而且不能快轉時會失敗，不會強制覆蓋）。
 * 內容跟遠端完全一樣時不會產生新的 commit。
 */
export async function pushSnapshot(target: GitHubTarget, files: ExportedFile[], message: string): Promise<PushResult> {
  if (!target.token) throw new Error('推送到 GitHub 需要 token')
  const api = new Api(target)
  const { branch } = await resolveBranch(api, target.branch)
  let head = await headCommit(api, branch)

  // 空的 repo：Git Data API 不能用，先用 Contents API 建第一個 commit
  if (!head) {
    const manifest = files.find((f) => f.path === MANIFEST)
    const isEmpty = await api.call<unknown[]>('GET', '/commits?per_page=1').then(
      (l) => l.length === 0,
      (e) => (e instanceof GitHubError && e.status === EMPTY_REPO ? true : Promise.reject(e)),
    )
    if (isEmpty) {
      await api.call('PUT', `/contents/${MANIFEST}`, {
        message: 'share-doc：初始化',
        content: toBase64(manifest?.data ?? new TextEncoder().encode('{}')),
        branch,
      })
      head = await headCommit(api, branch)
    }
  }

  const base = head ? await readTree(api, head) : null
  const remote = new Map((base?.entries ?? []).map((e) => [e.path, e]))
  const oldManifest = remote.get(MANIFEST) ? await api.call<{ content: string }>('GET', `/git/blobs/${remote.get(MANIFEST)!.sha}`).then((b) => fromBase64(b.content)) : null
  const owned = ownedPaths(oldManifest)

  const tree: { path: string; mode: string; type: 'blob'; sha: string | null }[] = []
  let uploaded = 0
  const want = new Set<string>()
  for (const f of files) {
    if (f.data.length > MAX_BLOB) throw new Error(`檔案太大，不能推到 GitHub：${f.path}`)
    want.add(f.path)
    const sha = await gitBlobSha(f.data)
    if (remote.get(f.path)?.sha === sha) continue
    const blob = await api.call<{ sha: string }>('POST', '/git/blobs', { content: toBase64(f.data), encoding: 'base64' })
    tree.push({ path: f.path, mode: '100644', type: 'blob', sha: blob.sha })
    uploaded++
  }
  let removed = 0
  for (const path of remote.keys()) {
    if (!want.has(path) && isOurs(path, owned)) {
      tree.push({ path, mode: '100644', type: 'blob', sha: null })
      removed++
    }
  }

  const url = (commit: string) => `https://github.com/${api.owner}/${api.name}/commit/${commit}`
  if (head && tree.length === 0) return { changed: false, commit: head, branch, url: url(head), uploaded: 0, removed: 0 }

  const newTree = await api.call<{ sha: string }>('POST', '/git/trees', base ? { base_tree: base.tree, tree } : { tree })
  if (base && newTree.sha === base.tree) return { changed: false, commit: head!, branch, url: url(head!), uploaded: 0, removed: 0 }
  const commit = await api.call<{ sha: string }>('POST', '/git/commits', { message, tree: newTree.sha, parents: head ? [head] : [] })
  if (head) await api.call('PATCH', `/git/refs/heads/${encodeURIComponent(branch)}`, { sha: commit.sha, force: false })
  else await api.call('POST', '/git/refs', { ref: `refs/heads/${branch}`, sha: commit.sha })
  return { changed: true, commit: commit.sha, branch, url: url(commit.sha), uploaded, removed }
}

/** 下載某個分支的所有檔案（給「從 GitHub 匯入」用）。 */
export async function fetchSnapshot(target: GitHubTarget): Promise<{ files: ExportedFile[]; commit: string; branch: string }> {
  const api = new Api(target)
  const { branch } = await resolveBranch(api, target.branch)
  const head = await headCommit(api, branch)
  if (!head) throw new Error(`分支 ${branch} 是空的`)
  const { entries } = await readTree(api, head)
  const files: ExportedFile[] = []
  for (const e of entries) {
    if ((e.size ?? 0) > MAX_BLOB) continue
    const b = await api.call<{ content: string; encoding: string }>('GET', `/git/blobs/${e.sha}`)
    files.push({ path: e.path, data: b.encoding === 'base64' ? fromBase64(b.content) : new TextEncoder().encode(b.content) })
  }
  return { files, commit: head, branch }
}

// ── 給 Host 用：設定、推送、自動推送 ──


/** Host 端的儲存（桌面版：workspaces.json + 系統鑰匙圈；Web 版：IndexedDB + localStorage）。 */
export interface GitHubLinkStore {
  getLink(): GitHubLink | null | Promise<GitHubLink | null>
  setLink(link: GitHubLink | null): void | Promise<void>
  getToken(): string | null | Promise<string | null>
  setToken(token: string | null): void | Promise<void>
  /** 目前工作區的匯出檔案（含 assets）。 */
  exportFiles(): ExportedFile[] | Promise<ExportedFile[]>
}

export interface GitHubExporterOptions {
  api?: string
  fetch?: typeof fetch
  /** 自動推送：停止編輯多久之後推（毫秒）。 */
  delay?: number
  onError?: (e: unknown) => void
}

export class GitHubExporter {
  private timer: ReturnType<typeof setTimeout> | null = null
  private running: Promise<GitHubPushResult> | null = null
  private disposed = false

  constructor(
    private readonly store: GitHubLinkStore,
    private readonly opts: GitHubExporterOptions = {},
  ) {}

  async config(): Promise<GitHubConfig | null> {
    const link = await this.store.getLink()
    return link ? { ...link, hasToken: !!(await this.store.getToken()) } : null
  }

  async configure(s: GitHubSettings | null) {
    if (!s) {
      await this.store.setLink(null)
      await this.store.setToken(null)
      return
    }
    const { owner, name } = parseRepo(s.repo)
    const old = await this.store.getLink()
    const repo = `${owner}/${name}`
    // 換了 repo 或分支，上一次推送的紀錄就不適用了
    const same = old && old.repo === repo && old.branch === s.branch.trim()
    await this.store.setLink({ repo, branch: s.branch.trim(), autoPush: s.autoPush, ...(same && old.lastPush ? { lastPush: old.lastPush } : {}) })
    if (s.token !== undefined) await this.store.setToken(s.token.trim() || null)
  }

  /** 推送；同時只會有一個推送在跑（第二個呼叫等第一個結束再推）。 */
  async push(): Promise<GitHubPushResult> {
    while (this.running) await this.running.catch(() => {})
    this.running = this.doPush()
    try {
      return await this.running
    } finally {
      this.running = null
    }
  }

  private async doPush(): Promise<GitHubPushResult> {
    const link = await this.store.getLink()
    if (!link) throw new Error('這個工作區還沒有設定 GitHub')
    const token = await this.store.getToken()
    if (!token) throw new Error('還沒有設定 GitHub token')
    const files = await this.store.exportFiles()
    try {
      const r = await pushSnapshot(
        { repo: link.repo, branch: link.branch || undefined, token, api: this.opts.api, fetch: this.opts.fetch },
        files,
        `share-doc：更新筆記（${new Date().toISOString().slice(0, 16).replace('T', ' ')}）`,
      )
      const latest = (await this.store.getLink()) ?? link
      await this.store.setLink({ ...latest, lastPush: { commit: r.commit, url: r.url, at: Date.now() }, lastError: undefined })
      return r
    } catch (e) {
      const latest = (await this.store.getLink()) ?? link
      await this.store.setLink({ ...latest, lastError: e instanceof Error ? e.message : String(e) })
      throw e
    }
  }

  /** 有修改時呼叫：有開自動推送的話，停止編輯一段時間後推送。 */
  schedule() {
    if (this.disposed) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(async () => {
      this.timer = null
      try {
        const link = await this.store.getLink()
        if (link?.autoPush && (await this.store.getToken())) await this.push()
      } catch (e) {
        ;(this.opts.onError ?? ((x) => console.error('[github] 自動推送失敗', x)))(e)
      }
    }, this.opts.delay ?? 60_000)
  }

  dispose() {
    this.disposed = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }
}
