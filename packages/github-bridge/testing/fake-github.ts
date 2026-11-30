// 測試用的假 GitHub：只實作 github-bridge 用到的 REST API（Git Data API + Contents API 的建立檔案）。
// 用真的 HTTP 伺服器（有 CORS），Node 的測試、瀏覽器的測試、Electron E2E 都能用。
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

interface Commit {
  tree: string
  parents: string[]
  message: string
}

interface Repo {
  defaultBranch: string
  isPrivate: boolean
  refs: Map<string, string>
  commits: Map<string, Commit>
  /** tree sha → path → blob sha（這裡的 tree 都是「完整展開」的，不分子目錄） */
  trees: Map<string, Map<string, string>>
  blobs: Map<string, Uint8Array>
}

export interface FakeGitHub {
  /** http://127.0.0.1:<port> */
  url: string
  token: string
  /** 建立 repo（空的）。 */
  createRepo(fullName: string, opts?: { private?: boolean; defaultBranch?: string }): void
  /** 某個分支目前的檔案（測試斷言用）。 */
  files(fullName: string, branch?: string): Map<string, string> | null
  /** 分支上的 commit 數。 */
  commitCount(fullName: string, branch?: string): number
  /** 模擬使用者在 GitHub 網頁上直接加檔案。 */
  commitFile(fullName: string, path: string, content: string, branch?: string): void
  close(): Promise<void>
}

const sha1 = (data: Uint8Array | string) => createHash('sha1').update(data).digest('hex')
const blobSha = (data: Uint8Array) => sha1(Buffer.concat([Buffer.from(`blob ${data.length}\0`), Buffer.from(data)]))
const treeSha = (entries: Map<string, string>) => sha1(JSON.stringify([...entries].sort(([a], [b]) => (a < b ? -1 : 1))))

export function startFakeGitHub(token = 'test-token'): Promise<FakeGitHub> {
  const repos = new Map<string, Repo>()
  const getRepo = (name: string) => repos.get(name.toLowerCase())

  const putTree = (repo: Repo, entries: Map<string, string>) => {
    const sha = treeSha(entries)
    repo.trees.set(sha, entries)
    return sha
  }
  const putCommit = (repo: Repo, c: Commit) => {
    const sha = sha1(JSON.stringify(c) + repo.commits.size)
    repo.commits.set(sha, c)
    return sha
  }
  const filesAt = (repo: Repo, branch: string) => {
    const head = repo.refs.get(branch)
    return head ? repo.trees.get(repo.commits.get(head)!.tree)! : null
  }

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, X-GitHub-Api-Version')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT')
    if (req.method === 'OPTIONS') return res.writeHead(204).end()
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const url = new URL(req.url ?? '/', 'http://x')
    // 測試用的管理端點（瀏覽器裡的測試也能用）：建立 repo、讀出分支的檔案
    if (url.pathname === '/_fake/repos' && req.method === 'POST') {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      const b = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { name: string; private?: boolean }
      api.createRepo(b.name, { private: b.private })
      return send(201, { ok: true })
    }
    if (url.pathname === '/_fake/files' && req.method === 'GET') {
      const f = api.files(url.searchParams.get('repo') ?? '', url.searchParams.get('branch') ?? undefined)
      return send(200, f ? Object.fromEntries(f) : null)
    }
    const m = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(url.pathname)
    if (!m) return send(404, { message: 'Not Found' })
    const full = `${m[1]}/${m[2]}`
    const repo = getRepo(full)
    const authed = req.headers.authorization === `Bearer ${token}`
    if (req.headers.authorization && !authed) return send(401, { message: 'Bad credentials' })
    if (!repo || (repo.isPrivate && !authed)) return send(404, { message: 'Not Found' })
    const rest = m[3] ?? ''
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {}
    const write = req.method !== 'GET'
    if (write && !authed) return send(401, { message: 'Requires authentication' })
    const empty = repo.refs.size === 0

    let r: RegExpExecArray | null
    if (req.method === 'GET' && rest === '') return send(200, { full_name: full, default_branch: repo.defaultBranch, private: repo.isPrivate })
    if (req.method === 'GET' && rest === '/commits') return empty ? send(409, { message: 'Git Repository is empty.' }) : send(200, [{ sha: [...repo.refs.values()][0] }])
    if ((r = /^\/git\/ref\/heads\/(.+)$/.exec(rest)) && req.method === 'GET') {
      if (empty) return send(409, { message: 'Git Repository is empty.' })
      const sha = repo.refs.get(decodeURIComponent(r[1]!))
      return sha ? send(200, { ref: `refs/heads/${r[1]}`, object: { sha, type: 'commit' } }) : send(404, { message: 'Not Found' })
    }
    if ((r = /^\/git\/commits\/([0-9a-f]+)$/.exec(rest)) && req.method === 'GET') {
      const c = repo.commits.get(r[1]!)
      return c ? send(200, { sha: r[1], tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })), message: c.message }) : send(404, { message: 'Not Found' })
    }
    if ((r = /^\/git\/trees\/([0-9a-f]+)$/.exec(rest)) && req.method === 'GET') {
      const t = repo.trees.get(r[1]!)
      if (!t) return send(404, { message: 'Not Found' })
      const tree = [...t].map(([path, sha]) => ({ path, mode: '100644', type: 'blob', sha, size: repo.blobs.get(sha)!.length }))
      return send(200, { sha: r[1], tree, truncated: false })
    }
    if ((r = /^\/git\/blobs\/([0-9a-f]+)$/.exec(rest)) && req.method === 'GET') {
      const b = repo.blobs.get(r[1]!)
      return b ? send(200, { sha: r[1], content: Buffer.from(b).toString('base64'), encoding: 'base64', size: b.length }) : send(404, { message: 'Not Found' })
    }
    if (empty && rest.startsWith('/git/')) return send(409, { message: 'Git Repository is empty.' })
    if (rest === '/git/blobs' && req.method === 'POST') {
      const data = new Uint8Array(Buffer.from(String(body.content), body.encoding === 'base64' ? 'base64' : 'utf8'))
      const sha = blobSha(data)
      repo.blobs.set(sha, data)
      return send(201, { sha })
    }
    if (rest === '/git/trees' && req.method === 'POST') {
      const base = body.base_tree ? repo.trees.get(String(body.base_tree)) : new Map<string, string>()
      if (!base) return send(422, { message: 'Invalid base_tree' })
      const next = new Map(base)
      for (const e of body.tree as { path: string; sha: string | null }[]) {
        if (e.sha === null) next.delete(e.path)
        else if (!repo.blobs.has(e.sha)) return send(422, { message: `Invalid sha ${e.sha}` })
        else next.set(e.path, e.sha)
      }
      return send(201, { sha: putTree(repo, next) })
    }
    if (rest === '/git/commits' && req.method === 'POST') {
      if (!repo.trees.has(String(body.tree))) return send(422, { message: 'Invalid tree' })
      const sha = putCommit(repo, { tree: String(body.tree), parents: body.parents as string[], message: String(body.message) })
      return send(201, { sha })
    }
    if ((r = /^\/git\/refs\/heads\/(.+)$/.exec(rest)) && req.method === 'PATCH') {
      const branch = decodeURIComponent(r[1]!)
      const cur = repo.refs.get(branch)
      const next = repo.commits.get(String(body.sha))
      if (!cur || !next) return send(422, { message: 'Reference does not exist' })
      if (!body.force && !next.parents.includes(cur)) return send(422, { message: 'Update is not a fast forward' })
      repo.refs.set(branch, String(body.sha))
      return send(200, { ref: `refs/heads/${branch}`, object: { sha: body.sha } })
    }
    if (rest === '/git/refs' && req.method === 'POST') {
      const branch = String(body.ref).replace(/^refs\/heads\//, '')
      if (repo.refs.has(branch)) return send(422, { message: 'Reference already exists' })
      repo.refs.set(branch, String(body.sha))
      return send(201, { ref: body.ref, object: { sha: body.sha } })
    }
    if ((r = /^\/contents\/(.+)$/.exec(rest)) && req.method === 'PUT') {
      const branch = String(body.branch ?? repo.defaultBranch)
      const data = new Uint8Array(Buffer.from(String(body.content), 'base64'))
      const sha = blobSha(data)
      repo.blobs.set(sha, data)
      const head = repo.refs.get(branch)
      const files = new Map(head ? repo.trees.get(repo.commits.get(head)!.tree)! : [])
      files.set(decodeURIComponent(r[1]!), sha)
      const commit = putCommit(repo, { tree: putTree(repo, files), parents: head ? [head] : [], message: String(body.message) })
      repo.refs.set(branch, commit)
      return send(201, { commit: { sha: commit } })
    }
    return send(404, { message: `Not implemented: ${req.method} ${rest}` })
  }

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      res.writeHead(500)
      res.end(JSON.stringify({ message: String(e) }))
    })
  })
  let api: FakeGitHub
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number }
      resolve((api = {
        url: `http://127.0.0.1:${addr.port}`,
        token,
        createRepo(name, opts = {}) {
          repos.set(name.toLowerCase(), {
            defaultBranch: opts.defaultBranch ?? 'main',
            isPrivate: opts.private ?? true,
            refs: new Map(),
            commits: new Map(),
            trees: new Map(),
            blobs: new Map(),
          })
        },
        files(name, branch) {
          const repo = getRepo(name)!
          const t = filesAt(repo, branch ?? repo.defaultBranch)
          return t ? new Map([...t].map(([p, sha]) => [p, Buffer.from(repo.blobs.get(sha)!).toString('utf8')])) : null
        },
        commitCount(name, branch) {
          const repo = getRepo(name)!
          let n = 0
          for (let c = repo.refs.get(branch ?? repo.defaultBranch); c; c = repo.commits.get(c)!.parents[0]) n++
          return n
        },
        commitFile(name, path, content, branch) {
          const repo = getRepo(name)!
          const b = branch ?? repo.defaultBranch
          const data = new Uint8Array(Buffer.from(content))
          const sha = blobSha(data)
          repo.blobs.set(sha, data)
          const head = repo.refs.get(b)
          const files = new Map(head ? repo.trees.get(repo.commits.get(head)!.tree)! : [])
          files.set(path, sha)
          repo.refs.set(b, putCommit(repo, { tree: putTree(repo, files), parents: head ? [head] : [], message: 'web edit' }))
        },
        close: () => new Promise((r) => server.close(() => r())),
      }))
    })
  })
}
