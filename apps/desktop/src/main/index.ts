import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron'
import { DesktopBackend, MemorySecrets, type SecretStore } from '@share-doc/host-electron/backend'
import { AWARENESS_CHANNEL, CALL_CHANNEL, dispatch, SYNC_STATUS_CHANNEL, UPDATE_CHANNEL, type Dialogs } from '@share-doc/host-electron/bridge'

// 測試時用環境變數指定獨立的資料目錄。
if (process.env.SD_USER_DATA) app.setPath('userData', process.env.SD_USER_DATA)

if (!app.requestSingleInstanceLock() && !process.env.SD_USER_DATA) app.quit()

let mainWindow: BrowserWindow | null = null

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    show: false,
    title: 'share-doc',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  })
  win.once('ready-to-show', () => win.show())

  // 不允許開新視窗或導覽到其他頁面；http(s) 連結交給系統瀏覽器。
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win.webContents.getURL()) e.preventDefault()
  })
  // 下載（例如 Relay 上的備份）：平常跳出存檔對話框；E2E 測試時直接存到指定的資料夾
  win.webContents.session.on('will-download', (_e, item) => {
    const dir = process.env.SD_TEST_DOWNLOAD_DIR
    if (dir) item.setSavePath(join(dir, item.getFilename()))
  })

  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))
  mainWindow = win
}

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
    const r = await dialog.showOpenDialog(mainWindow!, { title: '選擇要匯入的資料夾', properties: ['openDirectory'] })
    return r.canceled ? null : (r.filePaths[0] ?? null)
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
  ipcMain.handle(CALL_CHANNEL, (event, method: unknown, ...args: unknown[]) => {
    // 只接受來自主視窗的呼叫
    if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error('未授權的呼叫來源')
    if (typeof method !== 'string') throw new TypeError('method 必須是字串')
    return dispatch(backend, method, args, dialogs)
  })
  // 同步收到的遠端修改、同步狀態 → renderer
  backend.onUpdate((docId, update) => mainWindow?.webContents.send(UPDATE_CHANNEL, docId, update))
  backend.onSyncStatus((status) => mainWindow?.webContents.send(SYNC_STATUS_CHANNEL, status))
  backend.onAwareness((payload) => mainWindow?.webContents.send(AWARENESS_CHANNEL, payload))
  app.on('before-quit', () => backend.dispose())
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  }
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
