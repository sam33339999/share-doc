import { join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { DesktopBackend } from '@share-doc/host-electron/backend'
import { CALL_CHANNEL, dispatch, SYNC_STATUS_CHANNEL, UPDATE_CHANNEL, type Dialogs } from '@share-doc/host-electron/bridge'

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

void app.whenReady().then(() => {
  const backend = new DesktopBackend(join(app.getPath('userData'), 'data'))
  ipcMain.handle(CALL_CHANNEL, (event, method: unknown, ...args: unknown[]) => {
    // 只接受來自主視窗的呼叫
    if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error('未授權的呼叫來源')
    if (typeof method !== 'string') throw new TypeError('method 必須是字串')
    return dispatch(backend, method, args, dialogs)
  })
  // 同步收到的遠端修改、同步狀態 → renderer
  backend.onUpdate((docId, update) => mainWindow?.webContents.send(UPDATE_CHANNEL, docId, update))
  backend.onSyncStatus((status) => mainWindow?.webContents.send(SYNC_STATUS_CHANNEL, status))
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
