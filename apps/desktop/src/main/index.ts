import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron'
import { appLinkToHash, APP_SCHEME, formatRoute } from '@share-doc/host-api'
import { DesktopBackend, MemorySecrets, type SecretStore } from '@share-doc/host-electron/backend'
// electron-vite 把圖檔複製到 out/ 並換成它的路徑（asar 裡也讀得到）
import appIcon from '../../build/icon.png?asset'
import { AI_STREAM_CHANNEL, AWARENESS_CHANNEL, CALL_CHANNEL, createAiStreams, dispatch, NAVIGATE_CHANNEL, SYNC_STATUS_CHANNEL, UPDATE_CHANNEL, type Dialogs } from '@share-doc/host-electron/bridge'

// 測試時用環境變數指定獨立的資料目錄。
if (process.env.SD_USER_DATA) app.setPath('userData', process.env.SD_USER_DATA)

if (!app.requestSingleInstanceLock() && !process.env.SD_USER_DATA) app.quit()

// 外部的 share-doc://open/… 連結（只有打包好的 App 才向系統註冊，開發和測試時不要動到系統設定）
if (app.isPackaged && !process.env.SD_USER_DATA) app.setAsDefaultProtocolClient(APP_SCHEME)

/** 所有視窗共用同一個 backend（同一個工作區）；每個視窗的網址各自記著開的頁面。 */
const windows = new Set<BrowserWindow>()
/** 每個視窗以為自己開著的工作區（webContents.id → 工作區 ID）。 */
const windowWorkspace = new Map<number, string>()
/** 最後一個拿到焦點的視窗（選資料夾的對話框、外部連結用它）。 */
let mainWindow: BrowserWindow | null = null
/** 視窗關掉時中止它的 AI 串流（backend 準備好之後才有）。 */
let cancelAiStreams: (owner: number) => void = () => {}

function rendererUrl(hash: string) {
  return { url: process.env.ELECTRON_RENDERER_URL, file: join(__dirname, '../renderer/index.html'), hash: hash.replace(/^#/, '') }
}

function createWindow(hash = '') {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    show: false,
    title: 'share-doc',
    // Linux 的視窗／工作列圖示要自己給（沒裝 .desktop 時桌面環境找不到）；macOS、Windows 用打包進去的
    ...(process.platform === 'linux' ? { icon: appIcon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  })
  win.once('ready-to-show', () => win.show())
  windows.add(win)
  const contentsId = win.webContents.id
  win.on('focus', () => (mainWindow = win))
  win.on('closed', () => {
    windows.delete(win)
    windowWorkspace.delete(contentsId)
    cancelAiStreams(contentsId)
    if (mainWindow === win) mainWindow = [...windows].at(-1) ?? null
  })

  // 不允許開新視窗或導覽到其他頁面；http(s) 連結交給系統瀏覽器。
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win.webContents.getURL()) e.preventDefault()
  })
  // HTML 頁面的沙盒（iframe）只能載入 App 自己的外殼頁（index.html 旁邊的 sandbox*.html），
  // 不能自己導覽到外面的網站（CSP 的 frame-src 也會擋，這裡再擋一次）
  win.webContents.on('will-frame-navigate', (e) => {
    if (e.isMainFrame) return
    const base = win.webContents.getURL().replace(/[?#].*$/, '').replace(/[^/]*$/, '')
    if (!/^sandbox(-net)?\.html$/.test(e.url.startsWith(base) ? e.url.slice(base.length) : '')) e.preventDefault()
  })
  // 下載（例如 Relay 上的備份）：平常跳出存檔對話框；E2E 測試時直接存到指定的資料夾
  win.webContents.session.on('will-download', (_e, item) => {
    const dir = process.env.SD_TEST_DOWNLOAD_DIR
    if (dir) item.setSavePath(join(dir, item.getFilename()))
  })

  const target = rendererUrl(hash)
  if (target.url) void win.loadURL(target.hash ? `${target.url}#${target.hash}` : target.url)
  else void win.loadFile(target.file, target.hash ? { hash: target.hash } : undefined)
  mainWindow = win
  return win
}

/** 把視窗畫面上的一塊擷取成 PNG。範圍限制在視窗內容裡（座標是 CSS px）。 */
async function capturePage(win: BrowserWindow, rect: unknown): Promise<Uint8Array> {
  const r = rect as { x?: unknown; y?: unknown; width?: unknown; height?: unknown } | null
  // renderer 給的是 CSS 像素；視窗縮放過（檢視 → 放大／縮小）的話，視窗座標要乘上縮放比例
  const zoom = win.webContents.getZoomFactor()
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * zoom) : Number.NaN)
  const [x, y, width, height] = [n(r?.x), n(r?.y), n(r?.width), n(r?.height)]
  const [maxW, maxH] = win.getContentSize()
  if ([x, y, width, height].some(Number.isNaN) || x < 0 || y < 0 || width < 1 || height < 1) throw new TypeError('擷取的範圍不對')
  const area = { x, y, width: Math.min(width, maxW! - x), height: Math.min(height, maxH! - y) }
  if (area.width < 1 || area.height < 1) throw new TypeError('擷取的範圍在視窗外面')
  const image = await win.webContents.capturePage(area)
  return new Uint8Array(image.toPNG())
}

/** 外部連結：交給目前的視窗（換到那一頁），沒有視窗就開一個。 */
function openAppLink(url: string) {
  const hash = appLinkToHash(url)
  if (!hash) return
  const win = mainWindow ?? [...windows].at(-1)
  if (!win) {
    createWindow(hash)
    return
  }
  if (win.isMinimized()) win.restore()
  win.focus()
  win.webContents.send(NAVIGATE_CHANNEL, hash)
}

const linkIn = (argv: string[]) => argv.find((a) => a.startsWith(`${APP_SCHEME}://`))
// macOS 用 open-url 送連結，可能在 ready 之前就送來
let pendingLink: string | null = linkIn(process.argv) ?? null
app.on('open-url', (e, url) => {
  e.preventDefault()
  if (app.isReady()) openAppLink(url)
  else pendingLink = url
})

// 選資料夾的對話框。E2E 測試時用環境變數直接指定路徑（Playwright 無法操作原生對話框）。
const dialogs: Dialogs = {
  async pickExportDir() {
    if (process.env.SD_TEST_EXPORT_DIR) return process.env.SD_TEST_EXPORT_DIR
    const r = await dialog.showOpenDialog(mainWindow!, { title: '匯出到哪個資料夾', properties: ['openDirectory', 'createDirectory'] })
    return r.canceled ? null : (r.filePaths[0] ?? null)
  },
  async pickMirrorDir() {
    if (process.env.SD_TEST_MIRROR_DIR) return process.env.SD_TEST_MIRROR_DIR
    const r = await dialog.showOpenDialog(mainWindow!, { title: '鏡像到哪個資料夾（要是空的）', properties: ['openDirectory', 'createDirectory'] })
    return r.canceled ? null : (r.filePaths[0] ?? null)
  },
  async pickImportDir() {
    if (process.env.SD_TEST_IMPORT_DIR) return process.env.SD_TEST_IMPORT_DIR
    // macOS 的對話框可以同時選資料夾和檔案：Notion 的匯出（zip）可以直接選；其他平台要先解壓縮
    const mac = process.platform === 'darwin'
    const r = await dialog.showOpenDialog(mainWindow!, {
      title: mac ? '選擇要匯入的資料夾或 zip（Markdown、Obsidian vault、Notion 匯出）' : '選擇要匯入的資料夾（Markdown、Obsidian vault、解壓縮後的 Notion 匯出）',
      properties: mac ? ['openDirectory', 'openFile'] : ['openDirectory'],
      ...(mac ? { filters: [{ name: 'zip', extensions: ['zip'] }] } : {}),
    })
    return r.canceled ? null : (r.filePaths[0] ?? null)
  },
  openWindow(hash) {
    createWindow(hash)
  },
}

/**
 * token 之類的機密：用 safeStorage（macOS Keychain、Windows DPAPI、Linux 的 Secret Service）加密後存檔。
 * 系統沒有可用的加密時（例如沒有 keyring 的 Linux）只放在記憶體，App 關掉就忘記，不會寫出明文。
 */
function createSecrets(file: string): SecretStore {
  if (!safeStorage.isEncryptionAvailable()) {
    console.warn('[secrets] 系統沒有可用的加密，token 只會存在記憶體')
    return new MemorySecrets()
  }
  const load = (): Record<string, string> => {
    try {
      return existsSync(file) ? (JSON.parse(safeStorage.decryptString(readFileSync(file))) as Record<string, string>) : {}
    } catch {
      return {}
    }
  }
  return {
    get: (key) => load()[key] ?? null,
    set(key, value) {
      const all = load()
      if (value === null) delete all[key]
      else all[key] = value
      writeFileSync(`${file}.tmp`, safeStorage.encryptString(JSON.stringify(all)))
      renameSync(`${file}.tmp`, file)
    },
  }
}

void app.whenReady().then(() => {
  const data = join(app.getPath('userData'), 'data')
  const backend = new DesktopBackend(data, {
    secrets: createSecrets(join(app.getPath('userData'), 'secrets.bin')),
    // E2E 測試用假的 GitHub
    githubApi: process.env.SD_GITHUB_API,
  })
  const aiStreams = createAiStreams(backend)
  cancelAiStreams = (owner) => aiStreams.cancelOwner(owner)
  const others = (sender: Electron.WebContents) => [...windows].filter((w) => w.webContents !== sender && !w.isDestroyed())
  ipcMain.handle(CALL_CHANNEL, async (event, method: unknown, ...args: unknown[]) => {
    // 只接受來自自己的視窗的呼叫
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || !windows.has(win)) throw new Error('未授權的呼叫來源')
    if (typeof method !== 'string') throw new TypeError('method 必須是字串')
    // 別的視窗剛換了工作區、這個視窗還沒跟上：不能把舊工作區的修改寫進新的工作區
    if ((method === 'pushUpdate' || method === 'putBlob') && windowWorkspace.get(event.sender.id) !== backend.currentWorkspaceId) {
      throw new Error('這個視窗的工作區已經換掉了')
    }
    // AI 串流：一段一段送回發出請求的那個視窗（見 createAiStreams）
    if (method === 'aiStream') {
      const sender = event.sender
      return aiStreams.start(sender.id, args[0], args[1], (id, text) => !sender.isDestroyed() && sender.send(AI_STREAM_CHANNEL, id, text))
    }
    if (method === 'aiStreamCancel') return aiStreams.cancel(event.sender.id, args[0])
    // 閱讀器的「標示並截圖」：擷取發出請求的那個視窗畫面上的一塊
    if (method === 'capturePage') return capturePage(win, args[0])
    const result = await dispatch(backend, method, args, dialogs)
    if (method === 'openWorkspace') {
      const id = args[0] as string
      windowWorkspace.set(event.sender.id, id)
      // 所有視窗共用同一個工作區：其他視窗跟著換
      for (const w of others(event.sender)) {
        if (windowWorkspace.get(w.webContents.id) !== id) w.webContents.send(NAVIGATE_CHANNEL, formatRoute({ workspace: id, doc: null, row: null }))
      }
    } else if (method === 'pushUpdate') {
      // 這個視窗的修改 → 其他視窗（遠端的修改由 backend.onUpdate 送）
      for (const w of others(event.sender)) w.webContents.send(UPDATE_CHANNEL, args[0], args[1])
    }
    return result
  })
  const broadcast = (channel: string, ...a: unknown[]) => windows.forEach((w) => !w.isDestroyed() && w.webContents.send(channel, ...a))
  // 同步收到的遠端修改、同步狀態 → 每個視窗
  backend.onUpdate((docId, update) => broadcast(UPDATE_CHANNEL, docId, update))
  backend.onSyncStatus((status) => broadcast(SYNC_STATUS_CHANNEL, status))
  backend.onAwareness((payload) => broadcast(AWARENESS_CHANNEL, payload))
  app.on('before-quit', () => backend.dispose())
  createWindow(pendingLink ? (appLinkToHash(pendingLink) ?? '') : '')
  pendingLink = null
  app.on('activate', () => {
    if (windows.size === 0) createWindow()
  })
})

app.on('second-instance', (_e, argv) => {
  const link = linkIn(argv)
  if (link) return openAppLink(link)
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  }
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
