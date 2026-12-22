import { app, BrowserWindow, Menu, dialog, ipcMain, screen, shell } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const DEFAULT_WIDTH = 1360
const DEFAULT_HEIGHT = 860
const MIN_WIDTH = 420
const MIN_HEIGHT = 560
const MAX_MIGRATION_BYTES = 50 * 1024 * 1024
const isMac = process.platform === 'darwin'
const isSmoke = process.env.LYRIC_DESKTOP_SMOKE === '1'

if (!app.requestSingleInstanceLock()) {
  app.quit()
  process.exit(0)
}

let mainWindow = null
let backendServer = null
let migrateDatabaseFromFile = null
let validateLibraryShape = null
let serverUrl = ''
let serverOrigin = ''
let serverPort = 0
let dataDir = ''
let saveStateTimer = null
let shuttingDown = false

function getWindowStatePath() {
  return path.join(app.getPath('userData'), 'window-state.json')
}

function clampToWorkArea(bounds, workArea) {
  const width = Math.max(MIN_WIDTH, Math.min(bounds.width, workArea.width))
  const height = Math.max(MIN_HEIGHT, Math.min(bounds.height, workArea.height))
  const maxX = workArea.x + Math.max(0, workArea.width - width)
  const maxY = workArea.y + Math.max(0, workArea.height - height)
  const x = Math.min(Math.max(bounds.x, workArea.x), maxX)
  const y = Math.min(Math.max(bounds.y, workArea.y), maxY)
  return { x, y, width, height }
}

function loadWindowState() {
  const displays = screen.getAllDisplays()
  const primaryArea = screen.getPrimaryDisplay().workArea
  let saved = null
  try {
    saved = JSON.parse(fs.readFileSync(getWindowStatePath(), 'utf8'))
  } catch {
    saved = null
  }
  const width = Number.isFinite(saved?.width) ? Math.round(saved.width) : DEFAULT_WIDTH
  const height = Number.isFinite(saved?.height) ? Math.round(saved.height) : DEFAULT_HEIGHT
  const maximized = saved?.maximized === true
  const hasPos = Number.isFinite(saved?.x) && Number.isFinite(saved?.y)

  if (hasPos) {
    const x = Math.round(saved.x)
    const y = Math.round(saved.y)
    const matched = displays.find((display) => {
      const area = display.workArea
      const overlapX = Math.min(x + width, area.x + area.width) - Math.max(x, area.x)
      const overlapY = Math.min(y + height, area.y + area.height) - Math.max(y, area.y)
      return overlapX >= 120 && overlapY >= 60
    })
    if (matched) {
      return { ...clampToWorkArea({ x, y, width, height }, matched.workArea), maximized }
    }
  }

  return {
    width: Math.max(MIN_WIDTH, Math.min(width, primaryArea.width)),
    height: Math.max(MIN_HEIGHT, Math.min(height, primaryArea.height)),
    maximized,
  }
}

function saveWindowState(win) {
  if (isSmoke || !win || win.isDestroyed()) return
  try {
    const maximized = win.isMaximized()
    const bounds = maximized ? win.getNormalBounds() : win.getBounds()
    const payload = {
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      maximized,
    }
    const target = getWindowStatePath()
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, JSON.stringify(payload, null, 2), 'utf8')
  } catch {
    // Best-effort persistence only.
  }
}

function scheduleSaveWindowState(win) {
  if (isSmoke) return
  if (saveStateTimer) clearTimeout(saveStateTimer)
  saveStateTimer = setTimeout(() => {
    saveStateTimer = null
    saveWindowState(win)
  }, 250)
}

function getActiveWindow() {
  return BrowserWindow.getFocusedWindow() || (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null)
}

function openExternalIfHttp(rawUrl) {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      shell.openExternal(parsed.href).catch(() => {})
    }
  } catch {
    // Ignore malformed URLs.
  }
}

async function handleOpenDataDir() {
  try {
    const errorMessage = await shell.openPath(dataDir)
    if (errorMessage) return { ok: false, error: errorMessage }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function inspectMigrationFile(sourcePath) {
  const stat = fs.statSync(sourcePath)
  if (!stat.isFile()) throw new Error('请选择有效的 JSON 文件')
  if (stat.size > MAX_MIGRATION_BYTES) throw new Error('文件过大（超过 50 MiB）')
  const raw = fs.readFileSync(sourcePath, 'utf8')
  let parsed
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
  } catch {
    throw new Error('所选文件不是有效的 JSON 格式')
  }
  if (!validateLibraryShape(parsed)) {
    throw new Error('所选文件不是有效的歌词库 db.json 格式')
  }
  return {
    songs: parsed.songs.length,
    groups: parsed.groups.length,
    customDict: parsed.customDict.length,
  }
}

async function handleMigrateDb(parentWindow) {
  const win = parentWindow && !parentWindow.isDestroyed() ? parentWindow : getActiveWindow()
  try {
    const dialogResult = await dialog.showOpenDialog(win || undefined, {
      title: '选择要迁移的歌词库 db.json',
      properties: ['openFile'],
      filters: [{ name: 'JSON 数据库', extensions: ['json'] }],
    })
    if (dialogResult.canceled || !dialogResult.filePaths.length) {
      return { canceled: true }
    }
    const chosenPath = dialogResult.filePaths[0]
    const preview = inspectMigrationFile(chosenPath)
    const confirm = await dialog.showMessageBox(win || undefined, {
      type: 'warning',
      buttons: ['取消', '备份并迁移'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: '确认迁移歌词库',
      message: '确认用所选文件替换当前桌面歌词库？',
      detail: [
        `文件：${path.basename(chosenPath)}`,
        `包含：${preview.songs} 首歌曲、${preview.groups} 个分组、${preview.customDict} 条自定义词典。`,
        '',
        '当前桌面歌词库会先自动备份为 db.json.bak，然后被替换为所选文件。',
        '出于安全考虑，API Key 和分享链接不会被迁移；本机已保存的加密 API Key 将保持不变。',
      ].join('\n'),
    })
    if (confirm.response !== 1) {
      return { canceled: true }
    }
    const migrated = migrateDatabaseFromFile(chosenPath)
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.reload()
    }
    return { ok: true, songs: migrated.songs, groups: migrated.groups }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '迁移失败' }
  }
}

function buildAppMenu() {
  const template = []
  if (isMac) {
    template.push({
      label: '歌词工作台',
      submenu: [
        { label: '关于 歌词工作台', role: 'about' },
        { type: 'separator' },
        { label: '隐藏', role: 'hide' },
        { label: '隐藏其他', role: 'hideOthers' },
        { label: '全部显示', role: 'unhide' },
        { type: 'separator' },
        { label: '退出', role: 'quit' },
      ],
    })
  }

  template.push(
    {
      label: '文件',
      submenu: [
        {
          label: '打开数据目录',
          click: async () => {
            const result = await handleOpenDataDir()
            if (!result.ok) dialog.showErrorBox('无法打开数据目录', result.error || '未知错误')
          },
        },
        {
          label: '迁移已有 db.json…',
          click: async () => {
            const win = getActiveWindow()
            const result = await handleMigrateDb(win)
            if (result.canceled) return
            if (!result.ok) {
              dialog.showErrorBox('迁移失败', result.error || '未知错误')
              return
            }
            await dialog.showMessageBox(win || undefined, {
              type: 'info',
              title: '迁移完成',
              message: `已迁移 ${result.songs} 首歌曲、${result.groups} 个分组`,
              detail: '原桌面歌词库已备份至 db.json.bak。',
            })
          },
        },
        {
          label: '打印 / 导出 PDF',
          accelerator: 'CmdOrCtrl+P',
          click: () => {
            const win = getActiveWindow()
            if (win && !win.isDestroyed()) win.webContents.print()
          },
        },
        { type: 'separator' },
        isMac ? { label: '关闭窗口', role: 'close' } : { label: '退出', role: 'quit' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '重新加载', role: 'reload' },
        { label: '强制重新加载', role: 'forceReload' },
        { type: 'separator' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        { label: '重置缩放', role: 'resetZoom' },
        { type: 'separator' },
        { label: '切换全屏', role: 'togglefullscreen' },
        { label: '开发者工具', role: 'toggleDevTools' },
      ],
    },
  )

  if (isMac) {
    template.push({
      label: '窗口',
      submenu: [
        { label: '最小化', role: 'minimize' },
        { label: '缩放', role: 'zoom' },
        { type: 'separator' },
        { label: '前置全部窗口', role: 'front' },
      ],
    })
  }

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

function registerIpcHandlers() {
  ipcMain.handle('desktop:info', () => ({
    dataDir,
    version: app.getVersion(),
    platform: process.platform,
    port: serverPort,
  }))
  ipcMain.handle('desktop:open-data-dir', () => handleOpenDataDir())
  ipcMain.handle('desktop:migrate-db', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return handleMigrateDb(win)
  })
}

function closeBackendServer() {
  if (!backendServer) return Promise.resolve()
  const srv = backendServer
  backendServer = null
  return new Promise((resolve) => {
    let finished = false
    const done = () => {
      if (finished) return
      finished = true
      resolve()
    }
    const timer = setTimeout(done, 2000)
    timer.unref?.()
    try {
      if (!srv.listening) {
        clearTimeout(timer)
        done()
        return
      }
      srv.close(() => {
        clearTimeout(timer)
        done()
      })
      srv.closeAllConnections?.()
    } catch {
      clearTimeout(timer)
      done()
    }
  })
}

function createWindow() {
  const state = loadWindowState()
  const iconPath = path.resolve(__dirname, '..', 'build', 'icon.png')
  const win = new BrowserWindow({
    width: state.width,
    height: state.height,
    ...(state.x !== undefined && state.y !== undefined ? { x: state.x, y: state.y } : {}),
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    show: false,
    title: '歌词工作台',
    backgroundColor: '#f7f7fb',
    ...(fs.existsSync(iconPath) ? { icon: iconPath } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  mainWindow = win

  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalIfHttp(url)
    return { action: 'deny' }
  })

  win.webContents.on('will-navigate', (event, url) => {
    try {
      const parsed = new URL(url)
      if (parsed.origin === serverOrigin) return
      event.preventDefault()
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        shell.openExternal(parsed.href).catch(() => {})
      }
    } catch {
      event.preventDefault()
    }
  })

  win.on('resize', () => scheduleSaveWindowState(win))
  win.on('move', () => scheduleSaveWindowState(win))
  win.on('close', () => {
    if (saveStateTimer) {
      clearTimeout(saveStateTimer)
      saveStateTimer = null
    }
    saveWindowState(win)
  })
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })

  if (!isSmoke) {
    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return
      if (state.maximized) win.maximize()
      win.show()
    })
  } else {
    let smokeDone = false
    const smokeTimeout = setTimeout(async () => {
      if (smokeDone) return
      smokeDone = true
      console.error('DESKTOP_SMOKE_FAIL ' + JSON.stringify({ error: 'Timed out waiting for renderer load' }))
      await closeBackendServer()
      app.exit(1)
    }, 15000)
    smokeTimeout.unref?.()

    win.webContents.once('did-fail-load', async (_event, errorCode, errorDescription) => {
      if (smokeDone) return
      smokeDone = true
      clearTimeout(smokeTimeout)
      console.error('DESKTOP_SMOKE_FAIL ' + JSON.stringify({ error: `${errorCode}: ${errorDescription}` }))
      await closeBackendServer()
      app.exit(1)
    })

    win.webContents.once('did-finish-load', async () => {
      if (smokeDone) return
      try {
        const snapshot = await win.webContents.executeJavaScript(`
          new Promise((resolve) => {
            const started = Date.now();
            const check = () => {
              const root = document.getElementById('root');
              const rootHtmlLength = root ? root.innerHTML.length : 0;
              if (rootHtmlLength > 0 || Date.now() - started > 5000) {
                resolve({
                  title: document.title,
                  rootHtmlLength,
                  hasDesktopBridge: Boolean(window.lyricDesktop && window.lyricDesktop.isDesktop === true),
                  platform: window.lyricDesktop ? window.lyricDesktop.platform : null,
                });
                return;
              }
              setTimeout(check, 50);
            };
            check();
          })
        `)
        if (smokeDone) return
        smokeDone = true
        clearTimeout(smokeTimeout)
        console.log('DESKTOP_SMOKE_OK ' + JSON.stringify({
          url: serverUrl,
          port: serverPort,
          dataDir,
          ...snapshot,
        }))
        await closeBackendServer()
        app.exit(0)
      } catch (err) {
        if (smokeDone) return
        smokeDone = true
        clearTimeout(smokeTimeout)
        console.error('DESKTOP_SMOKE_FAIL ' + JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
        await closeBackendServer()
        app.exit(1)
      }
    })
  }

  win.loadURL(serverUrl)
  return win
}

app.on('second-instance', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
})

app.on('window-all-closed', () => {
  if (isSmoke || !isMac) {
    app.quit()
  }
})

app.on('activate', () => {
  if (!isSmoke && serverUrl && BrowserWindow.getAllWindows().length === 0) {
    createWindow()
  }
})

app.on('before-quit', (event) => {
  if (shuttingDown || !backendServer) return
  event.preventDefault()
  shuttingDown = true
  closeBackendServer().finally(() => {
    app.quit()
  })
})

async function start() {
  await app.whenReady()
  dataDir = process.env.LYRIC_DATA_DIR
    ? path.resolve(process.env.LYRIC_DATA_DIR)
    : path.join(app.getPath('userData'), 'data')
  fs.mkdirSync(dataDir, { recursive: true })

  process.env.LYRIC_DATA_DIR = dataDir
  process.env.LYRIC_HOST = '127.0.0.1'
  process.env.PORT = process.env.PORT !== undefined && process.env.PORT !== '' ? process.env.PORT : '0'
  process.env.ALLOW_LOCAL_LLM = process.env.ALLOW_LOCAL_LLM ?? 'true'

  const [serverModule, storageModule] = await Promise.all([
    import('../server/index.js'),
    import('../server/storage.js'),
  ])
  backendServer = serverModule.server
  migrateDatabaseFromFile = serverModule.migrateDatabaseFromFile
  validateLibraryShape = storageModule.validateLibraryShape

  const ready = await serverModule.serverReady
  serverUrl = ready.url
  serverOrigin = new URL(serverUrl).origin
  serverPort = ready.port

  buildAppMenu()
  registerIpcHandlers()
  createWindow()
}

start().catch((err) => {
  const message = err instanceof Error ? err.message : String(err)
  if (isSmoke) {
    console.error('DESKTOP_SMOKE_FAIL ' + JSON.stringify({ error: message }))
    closeBackendServer().finally(() => app.exit(1))
    return
  }
  dialog.showErrorBox('歌词工作台启动失败', message)
  closeBackendServer().finally(() => app.quit())
})
