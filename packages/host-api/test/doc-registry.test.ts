import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { DocRegistry, HOST_ORIGIN } from '../src/doc-registry'
import type { Host } from '../src/host'

function fakeHost() {
  const pushed: Uint8Array[] = []
  const listeners = new Map<string, (u: Uint8Array) => void>()
  const host: Host = {
    platform: 'web',
    openWindow: async () => {},
    aiConnection: async () => null,
    aiSaveConnection: async () => ({ origin: '', hasKey: false }),
    aiForget: async () => {},
    aiRequest: async () => ({ status: 0, body: '' }),
    aiStream: async () => ({ status: 0, body: '' }),
    listWorkspaces: async () => [],
    createWorkspace: async (name) => ({ id: 'w', name, createdAt: 0 }),
    renameWorkspace: async () => {},
    openWorkspace: async () => {},
    openDoc: async () => Y.encodeStateAsUpdate(new Y.Doc()),
    pushUpdate: async (_id, u) => void pushed.push(u),
    onUpdate: (id, cb) => {
      listeners.set(id, cb)
      return () => listeners.delete(id)
    },
    putBlob: async () => ({ id: 'x', mime: 'x', size: 0 }),
    getBlob: async () => null,
    blobStatus: async () => ({}),
    collectUnusedBlobs: async () => ({ used: 0, pending: 0, deleted: [], freed: 0 }),
    queryView: async () => ({ viewId: null, rows: [], computed: {}, propErrors: {}, total: 0 }),
    checkFormula: async () => ({ ok: true }),
    gifInfo: async () => {
      throw new Error('no gif')
    },
    gifFrame: async () => new Uint8Array(),
    gifThumbnails: async () => ({ meta: { frames: [], thumbWidth: 0, thumbHeight: 0 }, data: new Uint8Array() }),
    search: async () => [],
    backlinks: async () => [],
    openTasks: async () => [],
    cardPages: async () => [],
    listVersions: async () => [],
    getVersion: async () => null,
    saveVersion: async () => null,
    renameVersion: async () => {},
    deleteVersion: async () => {},
    getSyncConfig: async () => null,
    getMirror: async () => null,
    getGitHubConfig: async () => null,
    setGitHubConfig: async () => {},
    pushToGitHub: async () => {
      throw new Error('not used')
    },
    importFromGitHub: async () => {
      throw new Error('not used')
    },
    setMirror: async () => null,
    setSyncConfig: async () => {},
    onSyncStatus: () => () => {},
    sendAwareness: () => {},
    onAwareness: () => () => {},
    relayAccount: async () => null,
    relayLogin: async () => ({ ok: false, code: 'x', message: '' }),
    relayRegister: async () => ({ ok: false, code: 'x', message: '' }),
    relayLogout: async () => {},
    relayCall: async () => ({ ok: false, code: 'x', message: '' }),
    e2eeStatus: async () => ({ ok: false, code: 'x', message: '' }),
    deleteWorkspace: async () => {},
    relayMagicLink: async () => ({ ok: false, code: 'x', message: '' }),
    relayMagicPoll: async () => ({ ok: false, code: 'x', message: '' }),
    relayBackup: async () => ({ ok: false, code: 'x', message: '' }),
    relayMove: async () => ({ ok: false, code: 'x', message: '' }),
    e2eeRequestDevice: async () => ({ ok: false, code: 'x', message: '' }),
    e2eeCheckDevice: async () => ({ ok: false, code: 'x', message: '' }),
    e2eeDeviceRequests: async () => ({ ok: false, code: 'x', message: '' }),
    e2eeApproveDevice: async () => ({ ok: false, code: 'x', message: '' }),
    e2eeRejectDevice: async () => ({ ok: false, code: 'x', message: '' }),
    e2eeLinkKey: async () => ({ ok: false, code: 'x', message: '' }),
    e2eeAddLink: async () => {},
    leaveWorkspace: async () => ({ ok: false, code: 'x', message: '' }),
    relaySharedNodes: async () => ({ ok: false, code: 'x', message: '' }),
    e2eeSetup: async () => ({ ok: false, code: 'x', message: '' }),
    e2eeRestore: async () => ({ ok: false, code: 'x', message: '' }),
    e2eeEnable: async () => ({ ok: false, code: 'x', message: '' }),
    e2eeTokenKey: async () => ({ ok: false, code: 'x', message: '' }),
    exportFiles: async () => [],
    exportWorkspace: async () => null,
    importWorkspace: async () => null,
  }
  return { host, pushed, listeners }
}

describe('DocRegistry', () => {
  it('同一份文件只有一個實例', async () => {
    const { host } = fakeHost()
    const reg = new DocRegistry(host)
    const [a, b] = await Promise.all([reg.acquire('n'), reg.acquire('n')])
    expect(a).toBe(b)
  })

  it('本地修改會送出，Host 來的修改不會被送回去', async () => {
    const { host, pushed, listeners } = fakeHost()
    const reg = new DocRegistry(host)
    const doc = await reg.acquire('n')
    doc.getText('body').insert(0, 'local')
    await reg.flush()
    expect(pushed).toHaveLength(1)

    const remote = new Y.Doc()
    remote.getText('body').insert(0, 'remote ')
    listeners.get('n')!(Y.encodeStateAsUpdate(remote))
    await reg.flush()
    expect(pushed).toHaveLength(1)
    expect(doc.getText('body').toString()).toContain('remote')
    expect(HOST_ORIGIN).toBeTypeOf('symbol')
  })

  it('最後一個使用者 release 後才銷毀', async () => {
    const { host, listeners } = fakeHost()
    const reg = new DocRegistry(host)
    await reg.acquire('n')
    await reg.acquire('n')
    reg.release('n')
    expect(listeners.has('n')).toBe(true)
    reg.release('n')
    await new Promise((r) => setTimeout(r, 0))
    expect(listeners.has('n')).toBe(false)
  })
})
