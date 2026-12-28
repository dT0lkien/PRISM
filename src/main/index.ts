import { app, BrowserWindow, Menu, Tray, dialog, nativeImage, shell } from 'electron'
import { dirname, join } from 'node:path'
import { existsSync } from 'node:fs'
import { store, paths } from './store'
import { core } from './core'
import { updater } from './updater'
import { isAppUrl, registerIpc, setMainWindow, snapshot, wireCoreEvents } from './ipc'
import {
  clearStaleProxy,
  clearSystemProxy,
  elevationAttempted,
  emergencyCleanupSync,
  isElevated,
  killPidSync,
  killStrayCores,
  relaunchElevated,
  setAutoStart,
  waitForPreviousInstance,
  IS_WIN
} from './win'
import { zapret } from './zapret'
import { fetchSubscription, mergeSubscriptionNodes } from './subs'

const isDev = !app.isPackaged

/* reg, icacls, schtasks, powershell и прочие утилиты Prism зовёт по имени, а
   Node в Windows ищет такой файл сначала в текущем каталоге и только потом в
   PATH — проверено на живой машине. Текущий каталог достаётся от того, кто
   запустил Prism: откройте портативную версию прямо из «Загрузок», и
   подброшенный туда reg.exe запустится с правами администратора. Каталог
   самого exe доверен ровно настолько же, насколько сам exe, — уходим туда. */
if (IS_WIN) {
  try {
    process.chdir(dirname(process.execPath))
  } catch {
    /* остаёмся где были */
  }
}

let win: BrowserWindow | null = null
let tray: Tray | null = null
let quitting = false
let cleanedUp = false

const startMinimized = process.argv.includes('--minimized')

app.setAppUserModelId('com.prism.vpn')
// Аппаратное ускорение иногда конфликтует с виртуальными адаптерами на Windows
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')

function iconPath(name: string): string {
  const base = app.isPackaged ? join(process.resourcesPath, 'icons') : join(app.getAppPath(), 'resources/icons')
  return join(base, name)
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 940,
    minHeight: 640,
    show: false,
    frame: false,
    backgroundColor: '#0a0d14',
    title: 'Prism',
    icon: existsSync(iconPath('icon.png')) ? iconPath('icon.png') : undefined,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      /* preload берёт из electron только contextBridge и ipcRenderer, Node-модулей
         в нём нет — значит песочницу отключать не за чем, а с ней компрометация
         renderer перестаёт давать доступ к примитивам ОС и к Node в preload. */
      sandbox: true,
      spellcheck: false
    }
  })

  setMainWindow(win)

  win.on('ready-to-show', () => {
    if (!startMinimized) win?.show()
  })
  win.on('maximize', () => win?.webContents.send('evt:maximize', true))
  win.on('unmaximize', () => win?.webContents.send('evt:maximize', false))

  /* Windows завершает сеанс и промисов не ждёт: делаем всё синхронно и быстро,
     иначе ядро переживёт выключение, а в реестре останется мёртвый прокси. */
  win.on('session-end', () => {
    quitting = true
    cleanedUp = true
    try {
      emergencyCleanupSync(core.pid, store.get().savedProxy)
      // winws.exe из режима «вместе с Prism» — службу выключение Windows погасит само
      killPidSync(zapret.pid)
    } catch {
      /* всё равно выключаемся */
    }
    try {
      store.save(true)
    } catch {
      /* всё равно выключаемся */
    }
  })

  win.on('close', (e) => {
    if (!quitting && store.get().settings.closeToTray) {
      e.preventDefault()
      win?.hide()
    }
  })
  win.on('minimize', () => {
    if (store.get().settings.minimizeToTray) win?.hide()
  })
  win.on('closed', () => {
    win = null
  })

  // Внешние ссылки — в системный браузер, а не в окно приложения
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })

  /* Новые окна перехватываются выше, а навигация самого окна — нет. Уведи
     renderer на внешний адрес — и окно приложения станет браузером на чужой
     странице, у которой уже есть мост window.prism со всеми его каналами.
     Поэтому чужую навигацию отменяем и отдаём системному браузеру, как выше. */
  win.webContents.on('will-navigate', (e, url) => {
    if (isAppUrl(url)) return
    e.preventDefault()
    if (/^https?:\/\//i.test(url)) shell.openExternal(url)
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (isDev && devUrl) {
    win.loadURL(devUrl)
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

/* ─────────────────────────── трей ─────────────────────────── */

function trayImage(connected: boolean): Electron.NativeImage {
  const p = iconPath(connected ? 'tray-on.png' : 'tray-off.png')
  if (existsSync(p)) {
    const img = nativeImage.createFromPath(p)
    return IS_WIN ? img : img.resize({ width: 18, height: 18 })
  }
  return nativeImage.createEmpty()
}

function buildTrayMenu(): void {
  if (!tray) return
  const st = core.getState()
  const d = store.get()
  const active = d.nodes.find((n) => n.id === d.activeNodeId)
  const running = st.status === 'running'
  const z = zapret.getState()
  const zapretOn = z.status === 'running'

  tray.setToolTip(running ? `Prism — подключено${active ? `: ${active.name}` : ''}` : 'Prism — отключено')
  tray.setImage(trayImage(running))

  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: running ? '● Подключено' : '○ Отключено', enabled: false },
      { type: 'separator' },
      {
        label: running ? 'Отключить' : 'Подключить',
        click: async () => {
          if (running) await core.stop()
          else await core.start()
        }
      },
      {
        label: 'Режим',
        submenu: [
          {
            label: 'TUN (весь трафик)',
            type: 'radio',
            checked: d.settings.captureMode === 'tun',
            click: async () => {
              store.setSettings({ captureMode: 'tun' })
              win?.webContents.send('evt:snapshot', snapshot())
              await core.applyIfRunning()
            }
          },
          {
            label: 'Системный прокси',
            type: 'radio',
            checked: d.settings.captureMode === 'proxy',
            click: async () => {
              store.setSettings({ captureMode: 'proxy' })
              win?.webContents.send('evt:snapshot', snapshot())
              await core.applyIfRunning()
            }
          }
        ]
      },
      {
        label: zapretOn ? 'Выключить zapret' : 'Включить zapret',
        visible: z.supported && !!z.pack && !z.service.installed,
        click: async () => {
          if (zapretOn) await zapret.stop()
          else {
            const r = await zapret.start()
            if (!r.ok) win?.webContents.send('evt:toast', { kind: 'error', text: r.error ?? 'Zapret не запустился' })
          }
        }
      },
      { type: 'separator' },
      {
        label: 'Открыть Prism',
        click: () => {
          win?.show()
          win?.focus()
        }
      },
      {
        label: 'Выход',
        click: () => {
          quitting = true
          app.quit()
        }
      }
    ])
  )
}

function createTray(): void {
  try {
    tray = new Tray(trayImage(false))
  } catch {
    return // без иконки трея приложение всё равно должно работать
  }
  tray.on('click', () => {
    if (win?.isVisible()) win.focus()
    else {
      win?.show()
      win?.focus()
    }
  })
  buildTrayMenu()
  core.on('state', buildTrayMenu)
  // Меню перестраиваем только при смене статуса: вывод winws.exe тоже шлёт 'state'
  let zapretStatus = ''
  zapret.on('state', (z: { status: string; pack?: unknown; service: { installed: boolean } }) => {
    const key = `${z.status}:${!!z.pack}:${z.service.installed}`
    if (key === zapretStatus) return
    zapretStatus = key
    buildTrayMenu()
  })
}

/* ─────────────────────── автообновление подписок ─────────────────────── */

function scheduleSubscriptionUpdates(): void {
  const tick = async (): Promise<void> => {
    const d = store.get()
    const now = Date.now()
    for (const s of d.subscriptions) {
      if (!s.autoUpdate) continue
      const due = (s.updatedAt ?? 0) + Math.max(1, s.intervalHours) * 3600_000
      if (now < due) continue
      try {
        const { nodes: fresh, userInfo } = await fetchSubscription(s.url, s.id)
        const d = store.get()
        const { nodes } = mergeSubscriptionNodes(d.nodes, fresh, s.id)
        s.updatedAt = now
        s.userInfo = userInfo
        s.lastError = undefined
        // активный сервер мог исчезнуть из подписки — не оставляем висячий id, как в ручном обновлении
        const activeGone = !nodes.some((n) => n.id === d.activeNodeId)
        store.patch({ nodes, activeNodeId: activeGone ? nodes[0]?.id : d.activeNodeId })
        win?.webContents.send('evt:snapshot', snapshot())
      } catch (e: any) {
        s.lastError = String(e.message ?? e)
        store.save()
      }
    }
  }
  setTimeout(tick, 30_000)
  setInterval(tick, 30 * 60_000)
}

/* ─────────────────────────── жизненный цикл ─────────────────────────── */

app.on('second-instance', () => {
  if (win) {
    if (!win.isVisible()) win.show()
    if (win.isMinimized()) win.restore()
    win.focus()
  }
})

async function start(): Promise<void> {
  if (IS_WIN) {
    if (!(await isElevated())) {
      if (elevationAttempted) throw new Error('Windows запустила Prism без прав администратора')
      await relaunchElevated()
      app.exit(0)
      return
    }
    // После UAC старый процесс ещё может останавливать туннель и сохранять настройки.
    await waitForPreviousInstance()
  }
  if (!app.requestSingleInstanceLock()) {
    app.exit(0)
    return
  }

  store.load()

  // Хвосты после аварийного завершения: Windows не убивает дочерние процессы
  // вместе с родителем, поэтому ядро могло пережить падение или выключение
  // и до сих пор держать TUN-адаптер — для пользователя это «пропал интернет».
  const stray = await killStrayCores(paths.runtimeConfig, paths.core)
  const staleProxy = await clearStaleProxy(store.get().settings.localPort, store.get().savedProxy)

  registerIpc()
  wireCoreEvents()
  createWindow()

  if (stray.found) {
    const msg =
      stray.killed >= stray.found
        ? `Найдено зависшее ядро после прошлого сеанса (${stray.found}) — остановлено`
        : `Зависшее ядро найдено, но остановить не вышло: не хватает прав. Запустите Prism от администратора.`
    setTimeout(() => {
      win?.webContents.send('evt:toast', { kind: stray.killed >= stray.found ? 'warn' : 'error', text: msg })
    }, 2500)
  }
  if (store.loadWarning) {
    const text = store.loadWarning
    setTimeout(() => win?.webContents.send('evt:toast', { kind: 'warn', text }), 2000)
  }
  if (staleProxy) {
    setTimeout(() => {
      win?.webContents.send('evt:toast', {
        kind: 'warn',
        text: 'В системе остался прокси от прошлого сеанса — снят, интернет должен вернуться'
      })
    }, 3000)
  }
  createTray()
  scheduleSubscriptionUpdates()
  void zapret.init()

  // Перед установкой обновления гасим туннель и возвращаем системный прокси
  updater.onBeforeInstall = cleanup
  updater.init()

  const st = store.get().settings
  const elevated = await isElevated()
  if (st.autoConnect) {
    if (st.captureMode !== 'tun' || elevated) {
      setTimeout(() => void core.start(), 1200)
    }
  }

  if (IS_WIN && app.isPackaged) {
    void setAutoStart(st.autoStart, st.startMinimized).catch((e) => {
      console.error('[main] задача автозапуска:', e)
      void dialog.showMessageBox({ type: 'warning', title: 'Prism', message: 'Не удалось настроить автозапуск Prism', detail: String(e.message ?? e) })
    })
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
    else win?.show()
  })
}

void app.whenReady().then(start).catch((e) => {
  console.error('[main] запуск Prism:', e)
  dialog.showErrorBox('Не удалось запустить Prism', String(e.message ?? e))
  app.exit(1)
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    // Окно закрыто, но приложение живёт в трее — выход только через меню
    if (!store.get().settings.closeToTray) app.quit()
  }
})

app.on('before-quit', () => {
  quitting = true
})


async function cleanup(): Promise<void> {
  if (cleanedUp) return
  cleanedUp = true
  try {
    await core.stop(true)
  } catch {
    /* всё равно выходим */
  }
  try {
    // Служба живёт своей жизнью, а запущенный из Prism обход уходит вместе с ним
    await zapret.stop(true)
  } catch {
    /* всё равно выходим */
  }
  try {
    await clearSystemProxy(store.get().savedProxy)
  } catch {
    /* всё равно выходим */
  }
  store.save(true)
}

app.on('will-quit', (e) => {
  if (cleanedUp) return
  e.preventDefault()
  void cleanup().then(() => app.exit(0))
})

process.on('uncaughtException', (e) => {
  console.error('[main] необработанная ошибка:', e)
})

export { paths }
