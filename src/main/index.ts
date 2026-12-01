/**
 * Main process entry point.
 *
 * Responsibilities kept here: window and tray lifecycle, first-run relocation, wiring the
 * bridge to IPC, and orderly shutdown. Everything else lives in its own module.
 */

import { app, BrowserWindow, ipcMain, Menu, Tray, dialog, nativeImage, nativeTheme, protocol, session, shell } from 'electron'
import path from 'node:path'
import os from 'node:os'
import { ensureDirs, LOGS_DIR } from './storage/paths'
import { loadSettings, patchSettings } from './storage/settings'
import { getDb } from './storage/db'
import { detectHardware } from './hardware/gpu'
import { scanLibrary } from './models/library'
import { keepInPlace, type MoveProgress, type RelocationProposal } from './models/relocation'
import { downloadQueue } from './downloads/queue'
import { mcpManager } from './agent/mcp'
import { getHfToken } from './remote/auth'
import { apiServer } from './api/server'
import { remoteWeb } from './remote/web'
import { llama } from './runtime/llama'
import { vendorDiagnostics } from './runtime/binaries'
import { handlers, invokeBridge, setEmitter, setLibrary, shutdown, modelsDir, libraryFolders, startHardwareRefresh, stopHardwareRefresh, sweepSavedStatesAtLaunch, SHUTDOWN_LIMIT_MS } from './bridge'
import { handleMediaProtocol } from './chat/media'
import { installCrashHandlers, logger } from './log'
import { TRAY_ICON } from './tray-icon'
import { isAppUrl, isSafeExternalUrl } from './storage/inputs'
import { pathToFileURL } from 'node:url'
import { errorMessage } from '../shared/format'
import { sleep } from './util/sleep'

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
/**
 * The user has already said they want to quit, so the close prompt must not appear again.
 *
 * Deliberately separate from `shuttingDown`. One flag used to serve both purposes, and the two
 * questions have different answers: the tray's Quit and the close dialog's Quit both set it
 * before calling app.quit(), which then made `before-quit` believe shutdown had already run and
 * return immediately. Those are the two most likely ways to quit, and both left llama-server
 * holding VRAM, MCP servers running, and background jobs alive after the app was gone.
 */
let userChoseQuit = false
/** Set once the shutdown handler has taken responsibility for this quit. */
let shuttingDown = false

/**
 * One emitter feeds both surfaces: the desktop window over IPC, and every connected remote
 * browser over SSE. Neither can silently miss an event the other gets.
 *
 * Named rather than inlined into `setEmitter` so the tray — which is not a bridge caller — can
 * announce things through the same path.
 */
function emitToSurfaces(channel: string, payload: unknown): void {
  if (!mainWindow?.isDestroyed()) mainWindow?.webContents.send(channel, payload)
  remoteWeb.broadcast(channel, payload)
}

function createWindow(): void {
  /*
   * The app draws its own title bar.
   *
   * Windows still draws the window buttons, over the right of the app's toolbar, at the toolbar's
   * height and in its colours, so they look like part of it. On Windows 11 22H2 and later the
   * window's base is Mica, the system material that picks up the desktop behind it; the sidebar
   * lets it through and the content area paints over it. Dark, whatever the system theme, because
   * the interface is.
   */
  nativeTheme.themeSource = 'dark'
  const build = Number(os.release().split('.')[2] ?? 0)
  const mica = process.platform === 'win32' && build >= 22621 && !process.env.LLMM_E2E
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1040,
    minHeight: 660,
    show: false,
    // Matches --bg in the stylesheet, so the window does not flash another colour before paint.
    backgroundColor: mica ? '#00000000' : '#111214',
    ...(mica ? { backgroundMaterial: 'mica' as const } : {}),
    title: 'LLM Manager',
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#111214', symbolColor: '#a2a2ab', height: 48 },
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      additionalArguments: mica ? ['--llmm-mica'] : []
    }
  })

  /*
   * Under test with LLMM_E2E_HIDDEN, never on screen at all: the window is shown (so it paints and
   * runs animation frames exactly as a visible one does) but far outside every display, with no
   * taskbar button, and any later show or focus stays inactive. The suite can then run while
   * someone is using the machine without a window appearing over their work.
   */
  if (process.env.LLMM_E2E && process.env.LLMM_E2E_HIDDEN) {
    const win = mainWindow
    win.setSkipTaskbar(true)
    win.setPosition(-32000, -32000)
    win.show = (): void => {
      win.setPosition(-32000, -32000)
      win.showInactive()
    }
    win.focus = (): void => undefined
  }

  /*
   * A taskbar pin starts the newest version, whatever happens to the files around it.
   *
   * Windows pins whatever process owns the window, which here is the unpacked app in a folder
   * named after its version: a pin that breaks when the next version unpacks elsewhere. Telling
   * the shell what to relaunch makes a new pin point at the stub the launcher keeps in
   * %LOCALAPPDATA%\LLMManager, which starts whichever portable exe last ran, wherever it is now.
   * Before a launcher new enough to install the stub has run, the portable exe itself. Skipped
   * under test, where there is no launcher.
   */
  if (process.platform === 'win32' && !process.env.LLMM_E2E) {
    void import('./update').then(({ portableOrigin, stableEntry }) => {
      const exe = stableEntry() ?? portableOrigin()
      if (!exe || !mainWindow || mainWindow.isDestroyed()) return
      try {
        mainWindow.setAppDetails({
          appId: 'dev.llmmanager.app',
          relaunchCommand: `"${exe}"`,
          relaunchDisplayName: 'LLM Manager',
          appIconPath: exe,
          appIconIndex: 0
        })
      } catch (err) {
        logger.warn('window', 'could not set the taskbar relaunch command', { error: String(err) })
      }
    })
  }

  /*
   * Under test, appear without taking focus.
   *
   * The end-to-end suite runs several app instances at once, and `show()` pulls focus to each as
   * it opens — six windows grabbing the keyboard in turn, off whatever the person at the machine
   * was actually doing. Playwright drives the page over the debugging protocol rather than
   * through the OS, so nothing it does needs the window focused.
   */
  mainWindow.on('ready-to-show', () =>
    process.env.LLMM_E2E ? mainWindow?.showInactive() : mainWindow?.show()
  )

  // Round 11: ask on first close, then remember the answer.
  mainWindow.on('close', (event) => {
    if (userChoseQuit) return
    const settings = loadSettings()

    if (settings.ui.closeAction === 'quit') return
    if (settings.ui.closeAction === 'tray') {
      event.preventDefault()
      mainWindow?.hide()
      return
    }

    event.preventDefault()
    const choice = dialog.showMessageBoxSync(mainWindow!, {
      type: 'question',
      buttons: ['Minimise to tray', 'Quit'],
      defaultId: 0,
      cancelId: 0,
      title: 'Close LLM Manager',
      message: 'Keep running in the background?',
      detail:
        'Minimising to the tray keeps the loaded model in memory and the API server available. ' +
        'Quitting stops both, and disconnects anyone using the remote web UI.\n\n' +
        'This choice is remembered; change it in Settings.'
    })

    const action = choice === 1 ? 'quit' : 'tray'
    patchSettings({ ui: { closeAction: action } })

    if (action === 'quit') {
      userChoseQuit = true
      app.quit()
    } else {
      mainWindow?.hide()
    }
  })

  /*
   * A new version started by an update takes the place of the old exe once it has shown it runs.
   *
   * Its window loading, and still being alive a few seconds later, is that proof. Until then the
   * old exe is untouched, so a version that fails to come up costs nothing: every shortcut still
   * starts the one that worked.
   */
  if (process.env.LLMM_UPDATE_TARGET) {
    mainWindow.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isCrashed()) return
        void import('./update').then(({ completeUpdate }) => completeUpdate())
      }, 3000)
    })
  }

  const appUrl = process.env['ELECTRON_RENDERER_URL'] ?? pathToFileURL(path.join(__dirname, '../renderer/index.html')).href
  if (process.env['ELECTRON_RENDERER_URL']) {
    void mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  // External links open in the real browser, never inside the app window — and only web links:
  // file:, javascript: and custom protocols are handed to the operating system by openExternal.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) void shell.openExternal(url)
    else logger.warn('window', 'refused to open a link that is not http(s)', { url: String(url).slice(0, 200) })
    return { action: 'deny' }
  })

  // The window shows the app's own page and nothing else. A link click, a redirect or a file
  // dropped on the window would otherwise replace the interface (and its bridge) with whatever
  // it pointed at; web links are sent to the real browser instead.
  const guardNavigation = (event: { preventDefault: () => void }, url: string): void => {
    if (isAppUrl(url, appUrl)) return
    event.preventDefault()
    if (isSafeExternalUrl(url)) void shell.openExternal(url)
    else logger.warn('window', 'blocked navigation away from the app', { url: url.slice(0, 200) })
  }
  mainWindow.webContents.on('will-navigate', guardNavigation)
  mainWindow.webContents.on('will-redirect', guardNavigation)

  // A renderer that dies (out of memory, a GPU fault) leaves a blank window. Say why in the log
  // and bring the interface back, unless it keeps dying: then stop, rather than loop.
  const crashTimes: number[] = []
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    logger.error('window', 'the renderer process went away', { reason: details.reason, exitCode: details.exitCode })
    if (details.reason === 'clean-exit' || details.reason === 'killed') return
    const now = Date.now()
    crashTimes.push(now)
    while (crashTimes.length && now - crashTimes[0] > 60_000) crashTimes.shift()
    if (crashTimes.length > 3) {
      logger.error('window', 'the renderer keeps crashing; not reloading again')
      return
    }
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reload()
  })
}

function createTray(): void {
  /*
   * The tray mark, inlined so it needs nothing from the package layout.
   *
   * This was a 1x1 transparent PNG, with a note saying a real one would arrive at branding
   * time. Minimising to the tray is offered in the close dialog, so the placeholder meant the
   * app could hide itself behind an icon nobody could see, find or click. Generated by
   * scripts/make-icon.mjs from the same mark the sidebar draws, at every scale Windows asks for.
   */
  const icon = nativeImage.createEmpty()
  // One image per display scale, so the tray is drawn sharp at 100% and at 150% alike.
  for (const [scaleFactor, dataURL] of TRAY_ICON) icon.addRepresentation({ scaleFactor, dataURL })
  tray = new Tray(icon)
  tray.setToolTip('LLM Manager')

  const rebuild = (): void => {
    const loaded = llama.loaded
    tray?.setContextMenu(
      Menu.buildFromTemplate([
        { label: loaded ? `Loaded: ${loaded.model.filename}` : 'No model loaded', enabled: false },
        { label: apiServer.running ? `API on port ${apiServer.port}` : 'API server stopped', enabled: false },
        { type: 'separator' },
        {
          label: 'Show window',
          click: () => {
            mainWindow?.show()
            mainWindow?.focus()
          }
        },
        {
          label: 'Unload model',
          enabled: !!loaded,
          // Through the bridge, not straight to the runtime. Calling `llama.unload()` here
          // skipped the `model:status` the handler emits, so the window went on showing the
          // model as loaded — with a working composer that answered "No model is loaded".
          click: () => void invokeBridge('model:unload', [])
        },
        { type: 'separator' },
        {
          label: 'Quit',
          click: () => {
            userChoseQuit = true
            app.quit()
          }
        }
      ])
    )
  }

  rebuild()
  llama.on('status', rebuild)

  /*
   * A backend that dies takes the "loaded" badge with it.
   *
   * llama-server exiting on its own — an OOM, a crash, the user killing it — cleared the
   * runtime's state and rebuilt the tray, but told the window nothing. The sidebar went on
   * naming a model that was gone, and the composer stayed enabled until someone tried to use it.
   */
  llama.on('status', (s: { phase?: string }) => {
    if (s?.phase === 'exited' && !llama.loaded) emitToSurfaces('model:status', null)
  })
  tray.on('double-click', () => {
    mainWindow?.show()
    mainWindow?.focus()
  })
}

/** Register every bridge handler with ipcMain, so the desktop and remote share one surface. */
function registerIpc(): void {
  for (const channel of Object.keys(handlers)) {
    ipcMain.handle(channel, async (_event, ...args: unknown[]) => invokeBridge(channel, args))
    // The fire-and-forget form (`send` in the renderer) reaches the same handler. It used to be
    // registered for the permission reply alone, so the answer to an agent question, also sent
    // this way, was dropped: the dialog closed and the turn waited until it was stopped.
    ipcMain.on(channel, (_event, ...args: unknown[]) => {
      invokeBridge(channel, args).catch((err: unknown) =>
        logger.warn('ipc', `fire-and-forget ${channel} failed`, { error: err instanceof Error ? err.message : String(err) })
      )
    })
  }
}

async function firstRunChecks(): Promise<void> {
  // Through the bridge, which remembers the proposal: the move acts on that, not on anything it is handed.
  const proposal = (await invokeBridge('relocation:check', [])) as RelocationProposal | null
  if (!proposal) return

  const gb = (proposal.totalBytes / 1024 ** 3).toFixed(1)
  const options: Electron.MessageBoxOptions = {
    type: 'question',
    buttons: ['Move them here', 'Keep them there', 'Choose a folder'],
    defaultId: 0,
    title: 'Models folder found elsewhere',
    message: 'Your models are not beside the app.',
    /*
     * Three distinct paths, each labelled as what it actually is.
     *
     * This printed the destination *models folder* under "The app now lives at", so the dialog
     * claimed the application was inside a folder called LLMManagerModels — a folder which, in
     * the report that found this, did not exist at all. Being asked to approve moving seventeen
     * gigabytes on the strength of a path that is not what it says it is is not a decision
     * anyone can make correctly.
     */
    detail:
      `Found ${proposal.fileCount} files (${gb} GB) at:\n${proposal.from}\n\n` +
      `The app is now at:\n${proposal.appDir}\n\n` +
      `Moving them puts them at:\n${proposal.to}\n\n` +
      (proposal.sameVolume
        ? 'Both are on the same drive, so moving is instant.'
        : 'These are on different drives, so moving means a real copy and will take a while.')
  }
  // Over the window when there is one, and without freezing the main process while it is open.
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
  const { response: choice } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)

  if (choice === 1) {
    await invokeBridge('relocation:keep', [proposal.from])
    patchSettings({ modelsDir: proposal.from })
    return
  }

  if (choice === 2) {
    const picked = await dialog.showOpenDialog({ properties: ['openDirectory'] })
    if (!picked.canceled && picked.filePaths[0]) {
      patchSettings({ modelsDir: picked.filePaths[0] })
      // The person chose this folder in a dialog just now, so it is recorded directly; the bridge
      // only accepts the folder its own check found.
      keepInPlace(picked.filePaths[0])
    }
    return
  }

  // Nothing else listens to the move, so what it has to say (the models are in place but the old
  // folder could not be fully removed, or the move failed) is said here.
  const moved = (await invokeBridge('relocation:move', [])) as MoveProgress
  if (moved.error || moved.warning) {
    const note: Electron.MessageBoxOptions = {
      type: moved.error ? 'error' : 'warning',
      title: 'LLM Manager',
      message: moved.error ? 'The models could not be moved.' : 'The models were moved, with one thing to know.',
      detail: moved.error ?? moved.warning
    }
    if (parent && !parent.isDestroyed()) await dialog.showMessageBox(parent, note)
    else await dialog.showMessageBox(note)
  }
}

/*
 * Registered before the app is ready, which is the only time this call is allowed.
 *
 * `standard` gives the scheme a real origin so URLs parse as scheme://host/path; `stream` is
 * what lets a <video> issue range requests and seek instead of refetching from zero; `secure`
 * keeps it out of the mixed-content rules that would otherwise block it on a file:// page.
 * `supportFetchAPI` is off — nothing fetches these, they are only ever element sources.
 */
protocol.registerSchemesAsPrivileged([
  { scheme: 'llmm-media', privileges: { standard: true, secure: true, stream: true, supportFetchAPI: false } }
])

/*
 * One identity for every version, so the window, its pins and the stub that starts it all group
 * under one taskbar button rather than one per unpacked copy.
 */
if (process.platform === 'win32') app.setAppUserModelId('dev.llmmanager.app')

/*
 * Startup, as one function so a failure anywhere in it lands in one place (see the catch below).
 */
async function startApp(): Promise<void> {
  installCrashHandlers()
  // Started by an update: the version that started this one closes first, so the two never share the database.
  if (process.env.LLMM_UPDATE_FROM_PID) await (await import('./update')).waitForPreviousVersion()

  /*
   * One copy of the app at a time.
   *
   * Two copies share one database, one models folder and one API port, and the second would
   * start its own model server over the first's. Asked for only after waiting for the version
   * that started this one, which holds the lock until it has exited. Skipped under test, where
   * several instances run side by side on purpose, each with its own data folder.
   */
  if (!process.env.LLMM_E2E) {
    // Started by an update, the lock may still be held for a moment by the version that was ended
    // just above, so it is asked for again for a few seconds before giving up.
    const handingOver = !!process.env.LLMM_UPDATE_TARGET
    let locked = app.requestSingleInstanceLock()
    for (let i = 0; !locked && handingOver && i < 20; i++) {
      await sleep(250)
      locked = app.requestSingleInstanceLock()
    }
    if (!locked) {
      // A person who launched a second copy gets nothing: the first one comes forward. An update
      // that cannot take over is different, nothing else is about to appear and the exe was never
      // replaced, so it says so rather than exiting with no window and no message.
      if (handingOver) {
        dialog.showErrorBox(
          'LLM Manager is still running',
          'The update could not start because the previous copy of LLM Manager is still running. ' +
            'Close it from the system tray or Task Manager, then start LLM Manager again. ' +
            'Your files and settings were not changed.'
        )
      }
      app.exit(0)
      return
    }
    app.on('second-instance', () => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        createWindow()
        return
      }
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
    })
  }

  ensureDirs()
  // Opens the database (and runs any migration) here, before anything needs it; the busy timeout is set where it is opened.
  getDb()

  // Old staged uploads are cleared in the background; nothing waits on it. After ensureDirs so
  // the directory exists, and unawaited so a slow disk never delays the window.
  void handlers['attachments:prune']?.()

  /*
   * Update housekeeping, in the background: finish an install an older version put in the wrong
   * place, report one that never started, and, once the window is up and the disk is quiet, keep
   * every shortcut the user made pointing at the newest version.
   */
  // Chat's scratchpad: whatever a crash left in its folder goes, then idle files are swept from here on.
  void import('./scratchpad').then(({ startScratchpad }) => startScratchpad())

  void import('./update').then(async ({ repairMisplacedUpdate, settleUnfinishedUpdate, repairShortcuts }) => {
    await repairMisplacedUpdate()
    await settleUnfinishedUpdate()
    setTimeout(() => void repairShortcuts().catch((err: unknown) => logger.warn('update', 'shortcut repair failed', { error: String(err) })), 15_000)
  })

  setEmitter(emitToSurfaces)

  /*
   * Attached files, served back to the transcript.
   *
   * Addressed by attachment id rather than by path: the handler looks the id up in the database
   * and serves whatever that row points at, so the renderer has no way to name a file of its own
   * and no way to escape upward out of one.
   */
  protocol.handle('llmm-media', (request) => handleMediaProtocol(request))

  /*
   * The window asks the system for nothing it does not need.
   *
   * Everything is refused except the two things the interface really does: copying text, and
   * fullscreen for the video player. Camera, microphone, location, notifications, clipboard
   * reads and the rest are never requested by the app, so a page that somehow got into the
   * window could not use them either.
   */
  const allowed = new Set(['clipboard-sanitized-write', 'fullscreen'])
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => callback(allowed.has(permission)))
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => allowed.has(permission))

  registerIpc()
  createWindow()
  createTray()

  downloadQueue.setToken(getHfToken())
  downloadQueue.setConnections(loadSettings().downloads.connections)
  downloadQueue.recoverOnStart()
  // Sweep .partial files with no queue entry behind them. recoverOnStart has just marked
  // everything resumable as paused, so whatever is left is unreachable garbage — a cancelled
  // or crashed download that nothing can ever resume, sitting on many GB of disk.
  void downloadQueue.cleanPartials(modelsDir()).then(
    ({ removed, bytes }) => {
      if (removed) logger.info('downloads', `removed ${removed} orphaned partial(s), ${bytes} bytes`)
    },
    (err) => logger.warn('downloads', 'could not clean orphaned partials', err)
  )
  /*
   * Progress goes to both surfaces.
   *
   * These five were sent straight to the desktop window, so a remote browser watching a download
   * saw a queue that never moved, a library that never refreshed after one finished, and MCP
   * status that stayed blank — while the bridge's own events reached it fine. Parity is only
   * true if everything uses the same emitter.
   */
  downloadQueue.on('update', (list) => emitToSurfaces('downloads:update', list))
  downloadQueue.on('completed', () => {
    sweepSavedStatesAtLaunch()

  void scanLibrary(libraryFolders()).then((models) => {
      setLibrary(models)
      emitToSurfaces('library:update', models)
    })
  })

  // Offering to move the models is a courtesy; failing to ask must not stop the app from starting.
  try {
    await firstRunChecks()
  } catch (err) {
    logger.error('relocation', 'first-run check failed', String(err))
  }

  // Hardware detection runs on first launch without a wizard, so the library's compatibility
  // badges are accurate the moment it is opened.
  void detectHardware()
    .then((hw) => {
      logger.info('hardware', `backend=${hw.backend}`, hw.gpus.map((g) => g.name))
      // Log where the bundled binaries were looked for. A wrong vendor root is indistinguishable
      // from missing downloads in the UI, so record the resolved path on every launch.
      const vendor = vendorDiagnostics(hw.backend)
      logger.info('vendor', `root=${vendor.root} exists=${vendor.rootExists}`, {
        present: vendor.present,
        missing: vendor.missing
      })
      emitToSurfaces('hardware:update', hw)
      // From here the volatile figures — free VRAM, GPU load, free RAM — keep themselves current.
      startHardwareRefresh()
    })
    .catch((err) => logger.warn('hardware', 'detection failed', String(err)))

  void scanLibrary(libraryFolders())
    .then((models) => {
      setLibrary(models)
      emitToSurfaces('library:update', models)
    })
    .catch((err) => logger.warn('library', 'scan failed', String(err)))

  void mcpManager.connectAll().then((results) => {
    if (results.length) logger.info('mcp', `connected ${results.filter((r) => r.ok).length}/${results.length}`)
    emitToSurfaces('mcp:update', mcpManager.status())
  })

  // Remote access is never restarted at launch, so a saved "on" describes a session that is gone.
  // Left set, it would still count when the API server decides whether to listen beyond this machine.
  const saved = loadSettings()
  if (saved.remote.enabled) patchSettings({ remote: { ...saved.remote, enabled: false } })

  // Restart the API server if it was running when the app last closed.
  const settings = loadSettings()
  if (settings.server.enabled) {
    void invokeBridge('server:start', []).catch((err) => logger.warn('api', 'autostart failed', String(err)))
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
    else mainWindow?.show()
  })
}

app.whenReady().then(startApp).catch((err: unknown) => {
  logger.error('startup', 'the app could not start', err instanceof Error ? (err.stack ?? err.message) : String(err))
  // Past the point where the window exists the app is usable, if degraded, and the log has the reason.
  if (mainWindow && !mainWindow.isDestroyed()) return
  dialog.showErrorBox(
    'LLM Manager could not start',
    `${errorMessage(err)}

Details are in the log folder:
${LOGS_DIR}`
  )
  app.exit(1)
})

app.on('window-all-closed', () => {
  // Deliberately does not quit: the tray keeps the model and API alive.
  if (process.platform === 'darwin') return
  if (loadSettings().ui.closeAction === 'quit') app.quit()
})

app.on('before-quit', (event) => {
  if (shuttingDown) {
    // A second quit request while the first is still stopping children. Letting it through would end the
    // process mid-shutdown; app.exit(0) below does not raise this event again.
    event.preventDefault()
    return
  }
  shuttingDown = true
  userChoseQuit = true
  event.preventDefault()
  logger.info('app', 'shutting down')
  void (async () => {
    try {
      stopHardwareRefresh()
      let timer: NodeJS.Timeout | undefined
      const gaveUp = new Promise<'late'>((resolve) => {
        timer = setTimeout(() => resolve('late'), SHUTDOWN_LIMIT_MS)
      })
      const outcome = await Promise.race([shutdown().then(() => 'done' as const), gaveUp])
      clearTimeout(timer)
      if (outcome === 'late') logger.warn('app', `shutdown took longer than ${SHUTDOWN_LIMIT_MS / 1000}s; exiting anyway`)
    } catch (err) {
      logger.error('app', 'shutdown failed', String(err))
    } finally {
      // Whatever happened above, the app must actually end: a quit that stalls leaves a window-less process holding VRAM.
      app.exit(0)
    }
  })()
})
