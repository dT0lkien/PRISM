import { BrowserWindow, app, clipboard, dialog, ipcMain, shell } from 'electron'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { writeFileSync, mkdirSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, join, dirname } from 'node:path'
import type { AppRule, ConnectionItem, RoutingRule, Settings, Subscription, ZapretCheck, ZapretConfig, ZapretTestKind } from '@shared/types'
import { buildConfig } from '@shared/config-builder'
import { DEFAULT_ENABLED_PRESETS } from '@shared/defaults'
import { uid } from '@shared/parsers'
import { GAME_FILTERS, IPSET_MODES, YOUTUBE_WS_MODES, cleanList } from '@shared/zapret'
import { store, paths } from './store'
import { core } from './core'
import { updater } from './updater'
import { fetchSubscription, importManual, mergeSubscriptionNodes } from './subs'
import { zapret, zapretPaths } from './zapret'
import { applyFix, clearDiscordCache, hostsApply, hostsInfo, hostsRemove, resetNetwork, runDiagnostics } from './zapret-tools'
import {
  clearSystemProxy,
  getAppIcon,
  isElevated,
  IS_WIN,
  listRunningApps,
  relaunchElevated,
  setAutoStart
} from './win'

const exec = promisify(execFile)

let win: BrowserWindow | null = null
let elevationPending = false
export function setMainWindow(w: BrowserWindow): void {
  win = w
}

const send = (ch: string, payload?: unknown): void => {
  if (win && !win.isDestroyed()) win.webContents.send(ch, payload)
}

export function snapshot() {
  const d = store.get()
  return {
    settings: d.settings,
    nodes: d.nodes,
    subscriptions: d.subscriptions,
    appRules: d.appRules,
    customRules: d.customRules,
    enabledPresets: d.enabledPresets,
    activeNodeId: d.activeNodeId,
    totals: d.totals,
    zapret: d.zapret
  }
}

/* Свой ли адрес: в разработке renderer живёт на dev-сервере, в проде — на file://
   из loadFile. Нужно именно так, а не «запрещать всё»: перезагрузка страницы и
   полный reload от HMR — это навигация на тот же URL, и глухой запрет сломал бы
   npm run dev. У file:// origin равен "null", поэтому сверяем протокол. */
export function isAppUrl(url: string): boolean {
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  try {
    const u = new URL(url)
    return !app.isPackaged && devUrl ? u.origin === new URL(devUrl).origin : u.protocol === 'file:'
  } catch {
    return false
  }
}

const pushSnapshot = () => send('evt:snapshot', snapshot())
const toast = (kind: 'ok' | 'warn' | 'error', text: string) => send('evt:toast', { kind, text })

/* ─────────────────────── события ядра → окно ─────────────────────── */

let logSeq = 0
let lastTotalsSave = 0
let lastConnPush = 0

export function wireCoreEvents(): void {
  core.on('state', (s) => send('evt:state', s))

  core.on('log', (l: { level: string; message: string; source?: string }) => {
    send('evt:log', {
      id: ++logSeq,
      level: l.level,
      message: l.message,
      t: Date.now(),
      source: l.source ?? 'core'
    })
  })

  core.clash.on('traffic', (t: { up: number; down: number; t: number }) => {
    const d = store.get()
    d.totals.up += t.up
    d.totals.down += t.down
    if (Date.now() - lastTotalsSave >= 30000) {
      store.save()
      lastTotalsSave = Date.now()
    }
    if (win?.isVisible()) send('evt:traffic', { ...t, totalUp: d.totals.up, totalDown: d.totals.down })
  })

  core.clash.on('connections', (c: { items: ConnectionItem[]; up: number; down: number }) => {
    // Список соединений приходит раз в секунду и бывает объёмным — отдаём не чаще
    const now = Date.now()
    if (!win?.isVisible() || now - lastConnPush < 900) return
    lastConnPush = now
    send('evt:connections', c.items.slice(0, 400))
  })

  core.clash.on('log', (l: { level: string; message: string }) => {
    send('evt:log', { id: ++logSeq, level: l.level, message: l.message, t: Date.now(), source: 'core' })
  })

  zapret.on('state', (z) => send('evt:zapret', z))
  zapret.on('test', (t) => send('evt:zapretTest', t))
  zapret.on('snapshot', () => pushSnapshot())
  zapret.on('toast', (t: { kind: 'ok' | 'warn' | 'error'; text: string }) => toast(t.kind, t.text))
  zapret.on('log', (l: { level: string; message: string }) => {
    send('evt:log', { id: ++logSeq, level: l.level, message: l.message, t: Date.now(), source: 'zapret' })
  })

  updater.on('state', (u) => send('evt:update', u))
  updater.on('log', (l: { level: string; message: string }) => {
    send('evt:log', { id: ++logSeq, level: l.level, message: l.message, t: Date.now(), source: 'app' })
  })
}

/* ─────────────── проверка аргументов, пришедших из renderer ───────────────
   Renderer свой и изолирован (contextIsolation + CSP default-src 'self'), так что
   это не защита от активного противника, а защита в глубину: страховка от
   повреждённого состояния и от XSS, если он однажды случится. Поэтому только
   там, где кривой аргумент утекает дальше main: в конфиг ядра, в строку
   системного прокси или в прототип объекта. Без схем и без зависимостей. */

const isStr = (v: unknown): v is string => typeof v === 'string'

/** Порт уезжает в конфиг ядра и в строку системного прокси `127.0.0.1:${порт}`. */
const okPort = (v: unknown, prev: number): number =>
  Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535 ? (v as number) : prev

/** Неизвестное значение перечисления отбрасываем, оставляя прежнее. */
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], prev: T): T =>
  allowed.includes(v as T) ? (v as T) : prev

const CAPTURE_MODES = ['tun', 'proxy'] as const
const ROUTING_MODES = ['global', 'smart', 'whitelist', 'direct'] as const
const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error'] as const
const TUN_STACKS = ['mixed', 'gvisor', 'system'] as const
const DNS_STRATEGIES = ['prefer_ipv4', 'prefer_ipv6', 'ipv4_only', 'ipv6_only'] as const

/* Правим только пришедшие ключи: патч частичный, дописывать в него недостающее
   нельзя — settings:update по разнице before/after решает, перезапускать ли ядро. */
function cleanSettings(patch: Partial<Settings>, cur: Settings): Partial<Settings> {
  if (!patch || typeof patch !== 'object') return {}
  const out: Partial<Settings> = { ...patch }
  if ('localPort' in patch) out.localPort = okPort(patch.localPort, cur.localPort)
  if ('clashPort' in patch) out.clashPort = okPort(patch.clashPort, cur.clashPort)
  if ('captureMode' in patch) out.captureMode = oneOf(patch.captureMode, CAPTURE_MODES, cur.captureMode)
  if ('routingMode' in patch) out.routingMode = oneOf(patch.routingMode, ROUTING_MODES, cur.routingMode)
  if ('logLevel' in patch) out.logLevel = oneOf(patch.logLevel, LOG_LEVELS, cur.logLevel)
  if (patch.tun && 'stack' in patch.tun) {
    out.tun = { ...patch.tun, stack: oneOf(patch.tun.stack, TUN_STACKS, cur.tun.stack) }
  }
  if (patch.dns && 'strategy' in patch.dns) {
    out.dns = { ...patch.dns, strategy: oneOf(patch.dns.strategy, DNS_STRATEGIES, cur.dns.strategy) }
  }
  return out
}

/** Правим только пришедшие ключи zapret; стратегии и фейки — только из установленной сборки */
function cleanZapret(patch: Partial<ZapretConfig>, cur: ZapretConfig): ZapretConfig {
  if (!patch || typeof patch !== 'object') return cur
  const pack = zapret.getState().pack
  const out: ZapretConfig = { ...cur, lists: { ...cur.lists } }
  if (isStr(patch.strategy) && (!pack || pack.strategies.some((x) => x.id === patch.strategy))) out.strategy = patch.strategy
  if ('gameFilter' in patch) out.gameFilter = oneOf(patch.gameFilter, GAME_FILTERS, cur.gameFilter)
  if ('ipsetMode' in patch) out.ipsetMode = oneOf(patch.ipsetMode, IPSET_MODES, cur.ipsetMode)
  for (const k of ['fakeDiscord', 'fakeGame'] as const) {
    const v = patch[k]
    if (isStr(v) && (v === '' || pack?.fakes.includes(v))) out[k] = v
  }
  if (['off', 'multisplit', 'multidisorder'].includes(patch.telegramMode ?? '')) out.telegramMode = patch.telegramMode!
  if ('youtubeWs' in patch) out.youtubeWs = oneOf(patch.youtubeWs, YOUTUBE_WS_MODES, cur.youtubeWs)
  if (typeof patch.extraDomains === 'boolean') out.extraDomains = patch.extraDomains
  if (typeof patch.testOwnDomains === 'boolean') out.testOwnDomains = patch.testOwnDomains
  if (typeof patch.autoStart === 'boolean') out.autoStart = patch.autoStart
  if (typeof patch.checkUpdates === 'boolean') out.checkUpdates = patch.checkUpdates
  const l = patch.lists
  if (l && typeof l === 'object') {
    if ('general' in l) out.lists.general = cleanList(l.general, 'domain')
    if ('exclude' in l) out.lists.exclude = cleanList(l.exclude, 'domain')
    if ('ipset' in l) out.lists.ipset = cleanList(l.ipset, 'ip')
    if ('ipsetExclude' in l) out.lists.ipsetExclude = cleanList(l.ipsetExclude, 'ip')
  }
  return out
}

/** Ошибку отдаём полем, а не исключением: иначе в renderer приезжает «Error invoking remote method…» */
async function safe<T extends object>(fn: () => Promise<T> | T): Promise<({ ok: true } & T) | { ok: false; error: string }> {
  try {
    return { ok: true, ...(await fn()) }
  } catch (e: any) {
    return { ok: false, error: String(e?.message ?? e) }
  }
}

const FIXES: NonNullable<ZapretCheck['fix']>[] = ['tcp-timestamps', 'remove-windivert', 'remove-conflicts']
const LIST_NAMES = ['general', 'google', 'exclude', 'ipsetExclude', 'ipset', 'extra'] as const

/* ─────────────────────── регистрация обработчиков ─────────────────────── */

export function registerIpc(): void {
  /* Каналы отвечают только своей странице. Навигация наружу и новые окна уже
     закрыты, так что это страховка: если чужая страница всё же окажется в
     окне или во фрейме, моста к правам администратора у неё не будет. */
  const h = <A extends unknown[], R>(ch: string, fn: (...a: A) => R | Promise<R>): void => {
    ipcMain.handle(ch, async (e, ...args) => {
      if (!isAppUrl(e.senderFrame?.url ?? '')) throw new Error(`${ch}: вызов не из окна Prism`)
      return fn(...(args as A))
    })
  }

  /* — общее — */
  h('app:bootstrap', async () => {
    let coreVersion = ''
    try {
      const { stdout } = await exec(paths.core, ['version'], { timeout: 10000, windowsHide: true })
      coreVersion = (stdout.match(/sing-box version ([\w.\-]+)/) ?? [])[1] ?? ''
    } catch {
      coreVersion = 'не найдено'
    }
    return {
      snapshot: snapshot(),
      state: core.getState(),
      platform: process.platform,
      elevated: await isElevated(),
      isWindows: IS_WIN,
      appVersion: app.getVersion(),
      seenVersion: store.get().seenVersion,
      coreVersion
    }
  })

  /* — ядро — */
  h('core:start', () => core.start())
  h('core:stop', () => core.stop())
  h('core:restart', () => core.restart())
  h('core:elevate', async () => {
    if (!IS_WIN) return relaunchElevated()
    if (elevationPending) return true
    elevationPending = true
    try {
      if (await isElevated()) return true
      if (!(await relaunchElevated(true))) return false
      // Новый экземпляр дождётся штатного выхода и освобождения блокировки.
      setImmediate(() => app.quit())
      return true
    } finally {
      elevationPending = false
    }
  })
  h('core:closeConnection', (id: string) => (isStr(id) ? core.clash.closeConnection(id) : undefined))
  h('core:closeAllConnections', () => core.clash.closeAllConnections())

  /* — обновления — */
  h('update:state', () => updater.getState())
  h('update:check', () => updater.check())
  h('update:download', () => updater.download())
  h('update:install', () => updater.install())
  /* Окно «что изменилось» показано — больше для этой версии не показываем.
     StoreData целиком не возвращаем: в нём ключи серверов и clashSecret. */
  h('update:seen', () => {
    store.patch({ seenVersion: app.getVersion() })
  })

  /* — настройки — */
  h('settings:update', async (patch: Partial<Settings>) => {
    const before = store.get().settings
    const after = store.setSettings(cleanSettings(patch, before))
    pushSnapshot()

    // Изменения, требующие перезапуска ядра
    const restartKeys: (keyof Settings)[] = [
      'captureMode',
      'routingMode',
      'localPort',
      'allowLan',
      'clashPort',
      'tun',
      'dns',
      'discordFix',
      'blockQuic',
      'bypassPrivate',
      'logLevel',
      'extraConfig'
    ]
    if (restartKeys.some((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))) {
      await core.applyIfRunning()
    }
    if (before.autoUpdate !== after.autoUpdate) updater.reschedule()
    // startMinimized тоже: флаг --minimized записан в самой задаче автозапуска
    if (
      before.autoStart !== after.autoStart ||
      before.startMinimized !== after.startMinimized
    ) {
      await setAutoStart(after.autoStart, after.startMinimized).catch((e) =>
        toast('error', `Не удалось настроить автозапуск Prism: ${e.message ?? e}`)
      )
    }
    return snapshot()
  })

  h('settings:reset', async () => {
    const after = store.resetSettings()
    store.patch({ enabledPresets: [...DEFAULT_ENABLED_PRESETS] })
    pushSnapshot()
    await setAutoStart(after.autoStart, after.startMinimized).catch((e) =>
      toast('error', `Не удалось настроить автозапуск Prism: ${e.message ?? e}`)
    )
    await core.applyIfRunning()
    return snapshot()
  })

  /* — серверы — */
  h('nodes:select', (id: string) => (isStr(id) ? core.selectNode(id) : false))

  h('nodes:measure', async (id: string) => {
    const ms = await core.measure(id)
    const d = store.get()
    const n = d.nodes.find((x) => x.id === id)
    if (n) {
      n.latency = ms
      n.latencyCheckedAt = Date.now()
      store.save()
    }
    send('evt:latency', { id, ms })
    return ms
  })

  h('nodes:measureAll', async () => {
    await core.measureAll((id, ms) => {
      const n = store.get().nodes.find((x) => x.id === id)
      if (n) {
        n.latency = ms
        n.latencyCheckedAt = Date.now()
      }
      send('evt:latency', { id, ms })
    })
    store.save()
    pushSnapshot()
  })

  h('nodes:import', (text: string) => {
    const d = store.get()
    const { nodes, result } = importManual(text, d.nodes)
    store.patch({ nodes, activeNodeId: d.activeNodeId ?? nodes[0]?.id })
    pushSnapshot()
    return { result, snapshot: snapshot() }
  })

  h('nodes:remove', (ids: string[]) => {
    const d = store.get()
    const set = new Set(Array.isArray(ids) ? ids.filter(isStr) : [])
    const nodes = d.nodes.filter((n) => !set.has(n.id))
    const activeNodeId = set.has(d.activeNodeId ?? '') ? nodes[0]?.id : d.activeNodeId
    store.patch({ nodes, activeNodeId })
    pushSnapshot()
    return snapshot()
  })

  h('nodes:rename', (id: string, name: string) => {
    const n = isStr(id) ? store.get().nodes.find((x) => x.id === id) : undefined
    if (n && isStr(name)) {
      n.name = name.trim() || n.name
      store.save(true)
    }
    pushSnapshot()
    return snapshot()
  })

  h('nodes:exportLinks', () => store.get().nodes.map((n) => n.link).filter(Boolean).join('\n'))

  /* — подписки — */
  h('subs:add', async (url: string, name?: string) => {
    const id = uid()
    try {
      const { nodes: fresh, userInfo } = await fetchSubscription(url, id)
      const d = store.get()
      const { nodes, result } = mergeSubscriptionNodes(d.nodes, fresh, id)
      const sub: Subscription = {
        id,
        name: name?.trim() || hostOf(url),
        url,
        autoUpdate: true,
        intervalHours: 12,
        updatedAt: Date.now(),
        userInfo
      }
      store.patch({
        nodes,
        subscriptions: [...d.subscriptions, sub],
        activeNodeId: d.activeNodeId ?? nodes[0]?.id
      })
      pushSnapshot()
      return { result, snapshot: snapshot() }
    } catch (e: any) {
      return {
        result: { ok: false, added: 0, updated: 0, skipped: 0, names: [], error: String(e.message ?? e) },
        snapshot: snapshot()
      }
    }
  })

  h('subs:update', async (id: string) => {
    const d = store.get()
    const sub = isStr(id) ? d.subscriptions.find((s) => s.id === id) : undefined
    if (!sub) return { result: { ok: false, added: 0, updated: 0, skipped: 0, names: [], error: 'Подписка не найдена' }, snapshot: snapshot() }
    try {
      const { nodes: fresh, userInfo } = await fetchSubscription(sub.url, id)
      const { nodes, result } = mergeSubscriptionNodes(d.nodes, fresh, id)
      sub.updatedAt = Date.now()
      sub.userInfo = userInfo
      sub.lastError = undefined
      const activeGone = !nodes.some((n) => n.id === d.activeNodeId)
      store.patch({ nodes, activeNodeId: activeGone ? nodes[0]?.id : d.activeNodeId })
      pushSnapshot()
      return { result, snapshot: snapshot() }
    } catch (e: any) {
      sub.lastError = String(e.message ?? e)
      store.save()
      pushSnapshot()
      return { result: { ok: false, added: 0, updated: 0, skipped: 0, names: [], error: sub.lastError }, snapshot: snapshot() }
    }
  })

  h('subs:updateAll', async () => {
    for (const s of [...store.get().subscriptions]) {
      try {
        const d = store.get()
        const { nodes: fresh, userInfo } = await fetchSubscription(s.url, s.id)
        const { nodes } = mergeSubscriptionNodes(d.nodes, fresh, s.id)
        s.updatedAt = Date.now()
        s.userInfo = userInfo
        s.lastError = undefined
        // как в subs:update: активный сервер мог уйти из подписки — переключаемся на первый доступный
        const activeGone = !nodes.some((n) => n.id === store.get().activeNodeId)
        store.patch({ nodes, activeNodeId: activeGone ? nodes[0]?.id : store.get().activeNodeId })
      } catch (e: any) {
        s.lastError = String(e.message ?? e)
      }
    }
    store.save()
    pushSnapshot()
    return snapshot()
  })

  h('subs:remove', (id: string, withNodes: boolean) => {
    const d = store.get()
    if (!isStr(id)) return snapshot()
    const subscriptions = d.subscriptions.filter((s) => s.id !== id)
    const nodes = withNodes ? d.nodes.filter((n) => n.subscriptionId !== id) : d.nodes
    const activeNodeId = nodes.some((n) => n.id === d.activeNodeId) ? d.activeNodeId : nodes[0]?.id
    store.patch({ subscriptions, nodes, activeNodeId })
    pushSnapshot()
    return snapshot()
  })

  /* Object.assign писал в подписку любые ключи, а он идёт через [[Set]] — то есть
     ключ __proto__ в патче менял прототип объекта подписки. Редактируемых полей
     всего четыре, их и переносим поштучно; остальное игнорируем. */
  h('subs:patch', (id: string, patch: Partial<Subscription>) => {
    const s = store.get().subscriptions.find((x) => x.id === id)
    if (s && patch && typeof patch === 'object') {
      if (isStr(patch.name)) s.name = patch.name
      if (isStr(patch.url)) s.url = patch.url
      if (typeof patch.autoUpdate === 'boolean') s.autoUpdate = patch.autoUpdate
      /* NaN тут особенно вреден: в планировщике Math.max(1, NaN) даёт NaN,
         сравнение `now < due` становится false и подписка обновляется каждый тик. */
      if (Number.isFinite(patch.intervalHours) && (patch.intervalHours as number) >= 1) {
        s.intervalHours = patch.intervalHours as number
      }
    }
    store.save(true)
    pushSnapshot()
    return snapshot()
  })

  /* — правила — */
  h('rules:setApps', async (rules: AppRule[]) => {
    store.patch({ appRules: rules })
    pushSnapshot()
    await core.applyIfRunning()
    return snapshot()
  })

  h('rules:setCustom', async (rules: RoutingRule[]) => {
    store.patch({ customRules: rules })
    pushSnapshot()
    await core.applyIfRunning()
    return snapshot()
  })

  h('rules:setPresets', async (ids: string[]) => {
    store.patch({ enabledPresets: ids })
    pushSnapshot()
    await core.applyIfRunning()
    return snapshot()
  })

  /* — приложения — */
  h('apps:list', () => listRunningApps())
  h('apps:icon', (path: string) => getAppIcon(path))
  h('apps:pick', async () => {
    if (!win) return null
    const r = await dialog.showOpenDialog(win, {
      title: 'Выберите программу',
      properties: ['openFile'],
      filters: IS_WIN ? [{ name: 'Программы', extensions: ['exe'] }] : [{ name: 'Все файлы', extensions: ['*'] }]
    })
    if (r.canceled || !r.filePaths[0]) return null
    const path = r.filePaths[0]
    const exe = basename(path)
    return { exe, name: exe.replace(/\.exe$/i, ''), path, running: false, icon: await getAppIcon(path) }
  })

  /* — конфиг — */
  h('config:preview', () => {
    const d = store.get()
    return JSON.stringify(
      buildConfig({
        settings: d.settings,
        nodes: d.nodes,
        activeNodeId: d.activeNodeId,
        appRules: d.appRules,
        customRules: d.customRules,
        enabledPresets: d.enabledPresets,
        rulesDir: paths.rules,
        cachePath: paths.cache,
        clashSecret: '••••••••'
      }),
      null,
      2
    )
  })

  h('config:validate', async (json: string) => {
    if (!json.trim()) return { ok: true }
    try {
      JSON.parse(json)
    } catch (e: any) {
      return { ok: false, error: `Некорректный JSON: ${e.message}` }
    }
    // Проверяем итоговый конфиг целиком — вдруг пользователь сломал структуру
    const d = store.get()
    const merged = buildConfig({
      settings: { ...d.settings, extraConfig: json },
      nodes: d.nodes,
      activeNodeId: d.activeNodeId,
      appRules: d.appRules,
      customRules: d.customRules,
      enabledPresets: d.enabledPresets,
      rulesDir: paths.rules,
      cachePath: paths.cache,
      clashSecret: d.clashSecret
    })
    // В конфиге ключи всех серверов и clashSecret — после проверки не оставляем
    const tmp = join(paths.data, `check-${randomBytes(4).toString('hex')}.json`)
    try {
      writeFileSync(tmp, JSON.stringify(merged, null, 2), { mode: 0o600 })
      await exec(paths.core, ['check', '-c', tmp], { timeout: 30000, windowsHide: true, cwd: dirname(paths.core) })
      return { ok: true }
    } catch (e: any) {
      const out = `${e.stdout ?? ''}${e.stderr ?? ''}`.trim() || String(e.message ?? e)
      return { ok: false, error: out.split('\n')[0].replace(/\x1B\[[0-9;]*[A-Za-z]/g, '') }
    } finally {
      rmSync(tmp, { force: true })
    }
  })

  h('config:export', async () => {
    if (!win) return null
    const r = await dialog.showSaveDialog(win, {
      title: 'Сохранить конфиг sing-box',
      defaultPath: 'sing-box.json',
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (r.canceled || !r.filePath) return null
    const d = store.get()
    const cfg = buildConfig({
      settings: d.settings,
      nodes: d.nodes,
      activeNodeId: d.activeNodeId,
      appRules: d.appRules,
      customRules: d.customRules,
      enabledPresets: d.enabledPresets,
      rulesDir: paths.rules,
      cachePath: paths.cache,
      clashSecret: d.clashSecret
    })
    writeFileSync(r.filePath, JSON.stringify(cfg, null, 2), 'utf8')
    return r.filePath
  })

  /* — zapret — */
  h('zapret:state', () => zapret.getState())
  h('zapret:refresh', () => zapret.refresh())
  h('zapret:start', (strategy?: string) => zapret.start(isStr(strategy) ? strategy : undefined))
  h('zapret:stop', () => zapret.stop())
  h('zapret:config', (patch: Partial<ZapretConfig>) => {
    const before = store.get().zapret
    const after = cleanZapret(patch, before)
    store.patch({ zapret: after })
    pushSnapshot()
    const keys: (keyof ZapretConfig)[] = ['strategy', 'gameFilter', 'ipsetMode', 'fakeDiscord', 'fakeGame', 'lists', 'extraDomains', 'telegramMode', 'youtubeWs']
    if (keys.some((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))) zapret.scheduleApply()
    return snapshot()
  })
  h('zapret:installService', (strategy?: string) => safe(() => zapret.installService(isStr(strategy) ? strategy : undefined).then(() => ({}))))
  h('zapret:removeService', () => safe(() => zapret.removeService().then(() => ({}))))
  h('zapret:killForeign', () => safe(() => zapret.killForeign().then(() => ({}))))
  h('zapret:checkUpdate', () => zapret.checkUpdate())
  h('zapret:installLatest', () => safe(() => zapret.installLatest().then(() => ({}))))
  h('zapret:installFromFile', async () => {
    if (!win) return { ok: false, error: 'Окно не готово' }
    const r = await dialog.showOpenDialog(win, {
      title: 'Архив zapret-discord-youtube',
      properties: ['openFile'],
      filters: [{ name: 'Zip-архив', extensions: ['zip'] }]
    })
    if (r.canceled || !r.filePaths[0]) return { ok: false, error: '' }
    const file = r.filePaths[0]
    return safe(async () => ({ version: await zapret.installFromFile(file) }))
  })
  h('zapret:updateIpset', () => safe(async () => ({ count: await zapret.updateIpset() })))
  h('zapret:readList', (name: (typeof LIST_NAMES)[number]) =>
    zapret.readList(LIST_NAMES.includes(name) ? name : 'general')
  )
  h('zapret:diagnostics', () =>
    safe(async () => ({
      checks: IS_WIN
        ? await runDiagnostics({
            root: zapretPaths.root,
            packDir: zapret.getState().pack ? join(zapretPaths.packs, store.get().zapretPack ?? '') : undefined,
            localPort: store.get().settings.localPort
          })
        : []
    }))
  )
  h('zapret:fix', (fix: NonNullable<ZapretCheck['fix']>) =>
    safe(async () => {
      if (!FIXES.includes(fix)) throw new Error('Неизвестное исправление')
      const message = await applyFix(fix)
      await zapret.refresh()
      return { message }
    })
  )
  h('zapret:clearDiscord', () => safe(() => clearDiscordCache()))
  h('zapret:resetNetwork', () => safe(() => resetNetwork().then(() => ({}))))
  h('zapret:hosts', () => safe(async () => ({ info: await hostsInfo() })))
  h('zapret:hostsApply', () => safe(async () => ({ info: await hostsApply() })))
  h('zapret:hostsRemove', () => safe(async () => ({ info: await hostsRemove() })))
  /* VPN в режиме TUN забрал бы тестовый трафик в туннель — проверялся бы
     сервер, а не стратегия. Не отказываем, а ставим туннель на паузу и
     поднимаем после теста: человек нажал «Тест», думать за него — наша работа.
     Системный прокси не мешает: Node его не использует. */
  h('zapret:testStart', (kind: ZapretTestKind, ids: string[]) =>
    safe(async () => {
      const c = core.getState()
      const tun = c.status === 'running' && c.captureMode === 'tun'
      if (tun) await core.stop()
      try {
        await zapret.startTests(
          kind === 'dpi' ? 'dpi' : 'standard',
          Array.isArray(ids) ? ids.filter(isStr) : [],
          tun ? () => core.start() : undefined
        )
      } catch (e) {
        if (tun) await core.start()
        throw e
      }
      return {}
    })
  )
  h('zapret:useStrategy', (id: string) =>
    safe(async () => {
      if (!isStr(id) || !zapret.getState().pack?.strategies.some((x) => x.id === id)) throw new Error('В сборке нет такой стратегии')
      store.patch({ zapret: { ...store.get().zapret, strategy: id } })
      pushSnapshot()
      const r = await zapret.enable()
      if (!r.ok) throw new Error(r.error ?? 'Обход не включился')
      return {}
    })
  )
  h('zapret:testCancel', () => zapret.cancelTests())
  h('zapret:testState', () => zapret.getTest())
  h('zapret:report', () => {
    const f = zapret.getTest()?.file
    return f && existsSync(f) ? readFileSync(f, 'utf8') : ''
  })
  h('zapret:openReports', () => {
    mkdirSync(zapretPaths.reports, { recursive: true })
    shell.openPath(zapretPaths.reports)
  })
  h('zapret:openRoot', () => {
    if (existsSync(zapretPaths.root)) shell.openPath(zapretPaths.root)
  })

  /* — система — */
  h('system:openDataDir', () => {
    if (!existsSync(paths.data)) mkdirSync(paths.data, { recursive: true })
    shell.openPath(paths.data)
  })
  h('system:resetSystemProxy', async () => {
    await clearSystemProxy(store.get().savedProxy)
    toast('ok', 'Системный прокси сброшен')
  })
  h('system:openExternal', (url: string) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url)
  })
  h('system:clipboardRead', () => clipboard.readText())
  h('system:clipboardWrite', (t: string) => clipboard.writeText(t))

  /* — окно — */
  h('window:minimize', () => win?.minimize())
  h('window:maximize', () => (win?.isMaximized() ? win.unmaximize() : win?.maximize()))
  h('window:close', () => win?.close())
  h('window:isMaximized', () => !!win?.isMaximized())
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return 'Подписка'
  }
}
