/* Проверка zapret без Windows: разбор стратегий, списки, hosts, установка сборки.
   winws.exe здесь не запустить, зато всё, что готовит ему аргументы и файлы,
   гоняется на настоящем релизе Flowseal — если сборка поменяет формат, тест
   это заметит раньше пользователей. */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { createServer as createTcpServer, type AddressInfo } from 'node:net'
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { deflateRawSync } from 'node:zlib'
import {
  DEFAULT_ZAPRET,
  TELEGRAM_CIDRS,
  withTelegramProfile,
  EXTRA_DOMAINS,
  IPSET_PLACEHOLDER,
  cleanList,
  compareStrategies,
  expandStrategy,
  formatReport,
  GITHUB_ACCELERATORS,
  hostsAllowed,
  hostsStatus,
  ipsetContent,
  mergeHosts,
  TEST_SERVICES,
  formatServicesReport,
  parseStrategy,
  pickBest,
  serviceStatus,
  removeHostsBlock,
  strategyLabel,
  summarizeStrategy,
  toCommandLine,
  isUserService,
  serviceName,
  userService,
  userTestDomains
} from '../src/shared/zapret'
import { loadCheck, siteHost, mtprotoCheck, fetchFirst } from '../src/main/zapret-net'
import { unzip } from '../src/main/unzip'
import { store } from '../src/main/store'
import { zapret, zapretPaths } from '../src/main/zapret'
import type { ZapretServiceResult, ZapretStrategyResult } from '../src/shared/types'

let pass = 0
let fail = 0
const ok = (name: string, cond: boolean, extra = ''): void => {
  console.log(`  ${cond ? '✅' : '❌'} ${name}${extra ? ` — ${extra}` : ''}`)
  cond ? pass++ : fail++
}
const throws = (fn: () => unknown): boolean => {
  try {
    fn()
    return false
  } catch {
    return true
  }
}

/* ─── маленький zip-писатель: deflate, без зависимостей ─── */
const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc32 = (b: Buffer): number => {
  let c = 0xffffffff
  for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function zip(files: Record<string, string | Buffer>): Buffer {
  const locals: Buffer[] = []
  const central: Buffer[] = []
  let off = 0
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content)
    const comp = deflateRawSync(data)
    const n = Buffer.from(name)
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(8, 8)
    lh.writeUInt32LE(crc32(data), 14)
    lh.writeUInt32LE(comp.length, 18)
    lh.writeUInt32LE(data.length, 22)
    lh.writeUInt16LE(n.length, 26)
    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt16LE(20, 4)
    ch.writeUInt16LE(20, 6)
    ch.writeUInt16LE(8, 10)
    ch.writeUInt32LE(crc32(data), 16)
    ch.writeUInt32LE(comp.length, 20)
    ch.writeUInt32LE(data.length, 24)
    ch.writeUInt16LE(n.length, 28)
    ch.writeUInt32LE(off, 42)
    locals.push(lh, n, comp)
    central.push(ch, n)
    off += 30 + n.length + comp.length
  }
  const cd = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(Object.keys(files).length, 8)
  end.writeUInt16LE(Object.keys(files).length, 10)
  end.writeUInt32LE(cd.length, 12)
  end.writeUInt32LE(off, 16)
  return Buffer.concat([...locals, cd, end])
}

async function main(): Promise<void> {
  /* Второй процесс для проверки на Windows: так моделируется новый запуск
     Prism, который заново настраивает права на уже установленную сборку */
  if (process.env.ZAPRET_TEST_REOPEN) {
    store.load()
    await zapret.init()
    process.exit(0)
  }
  /* ─────────────────────────── разбор стратегии ─────────────────────────── */

  console.log('\n▸ Разбор bat-файла стратегии')
  const BAT = [
    '@echo off',
    'set "BIN=%~dp0bin\\"',
    'start "zapret: %~n0" /min "%BIN%winws.exe" --wf-tcp=80,443,%GameFilterTCP% --wf-udp=443,%GameFilterUDP% ^',
    '--filter-udp=443 --hostlist="%LISTS%list-general.txt" --dpi-desync=fake --dpi-desync-fake-quic="%BIN%quic_initial_www_google_com.bin" --new ^',
    '--filter-tcp=443 --dpi-desync=fake,multisplit --dpi-desync-fooling=ts --dpi-desync-fake-tls=^! --new ^',
    '--filter-udp=%GameFilterUDP% --dpi-desync-fake-unknown-udp="%BIN%ACTIVE_GAME_UDP.bin"',
    'echo done'
  ].join('\r\n')
  const args = parseStrategy(BAT)!
  ok('аргументы найдены', !!args && args.length === 14, `${args?.length} шт.`)
  ok('переносы строк ^ склеены, echo не попал', !args.some((a) => a.includes('echo')))
  ok('кавычки сняты', args.includes('--hostlist=%LISTS%list-general.txt'))
  ok('^! раскрыт в !', args.includes('--dpi-desync-fake-tls=!'))
  ok('описание берёт только TCP-секции', summarizeStrategy(args) === 'fake + multisplit · ts', summarizeStrategy(args))
  ok('без winws.exe — null', parseStrategy('@echo off\r\necho hi') === null)

  console.log('\n▸ Подстановка путей и портов')
  const ctx = { bin: 'C:\\Z\\bin\\', lists: 'C:\\Z\\run\\', gameFilter: 'off' as const }
  const off = expandStrategy(args, ctx)
  ok('игры выключены — порт-заглушка 12', off[0] === '--wf-tcp=80,443,12' && off.includes('--filter-udp=12'))
  const all = expandStrategy(args, { ...ctx, gameFilter: 'tcp', fakeGame: 'stun' })
  ok('игры по TCP — 1024-65535 только для TCP', all[0] === '--wf-tcp=80,443,1024-65535' && all[1] === '--wf-udp=443,12')
  ok('фейк для игр подменён', all.includes('--dpi-desync-fake-unknown-udp=C:\\Z\\bin\\stun.bin'))
  ok('пути подставлены', off.includes('--hostlist=C:\\Z\\run\\list-general.txt'))
  ok('неизвестная переменная — ошибка', throws(() => expandStrategy(['--x=%SECRET%'], ctx)))
  ok('кавычка в аргументе — ошибка', throws(() => expandStrategy(['--x="a"'], ctx)))
  ok('командная строка службы', toCommandLine(['--a=1', '--b=C:\\Program Data\\x.txt']) === '--a=1 "--b=C:\\Program Data\\x.txt"')

  console.log('\n▸ Сборка 2.x: winws2, lua и YouTube WS')
  // Формат bat сборки 2.x: пустые строки между продолжениями, %LUA%, токены WS-профиля
  const BAT2 = [
    '@echo off',
    'set "BIN=%~dp0bin\\"',
    'set "LUA=%~dp0lua\\"',
    'start "zapret: %~n0" /min "%BIN%winws2.exe" --wf-tcp-out=80,443,%GameFilterTCP% --wf-udp-out=443,%GameFilterUDP% %YoutubeWSOptions% ^',
    '',
    '--lua-init=@"%LUA%blobs.lua" ^',
    '--new ^',
    '',
    '--name="Youtube" --filter-tcp=443 --hostlist="%LISTS%list-google.txt" --lua-desync=fake:blob=ACTIVE_DISCORD:repeats=6 ^',
    '%YoutubeWSProfile% --lua-desync=multisplit:pos=1:seqovl=681 ^',
    '--lua-desync=fake:blob=ACTIVE_GAME:repeats=12:payload=all',
    'echo done'
  ].join('\r\n')
  const args2 = parseStrategy(BAT2)
  ok('winws2 тоже находится', !!args2, 'null')
  ok('пустая строка не обрывает команду', !!args2 && args2.includes('%YoutubeWSProfile%') && !args2.some((a) => a.includes('echo')))
  ok('кавычки вокруг lua-пути сняты', !!args2 && args2.includes('--lua-init=@%LUA%blobs.lua'))
  const ctx2 = {
    bin: 'C:\\Z\\bin\\',
    lists: 'C:\\Z\\run\\',
    lua: 'C:\\Z\\lua\\',
    gameFilter: 'off' as const,
    youtubeWs: 'ws-disorder' as const,
    blobs: { quic_initial_www_google_com_2: 'quic_google2' }
  }
  const e2 = expandStrategy(args2!, { ...ctx2, fakeDiscord: 'quic_initial_www_google_com_2' })
  ok('пути lua подставлены', e2.includes('--lua-init=@C:\\Z\\lua\\blobs.lua'))
  ok('профиль WS разворачивается аргументами', e2.includes('--name=GooglevideoWS') && e2.includes('--lua-desync=multidisorder:pos=1,midsld-1:ip_id=zero') && e2.includes('--wf-tcp-empty=1'))
  ok('fake подменяется именем blob', e2.includes('--lua-desync=fake:blob=quic_google2:repeats=6') && !e2.some((a) => a.includes('ACTIVE_DISCORD')))
  ok('WS выключен — профиля нет', !expandStrategy(args2!, { ...ctx2, youtubeWs: 'off' }).includes('--name=GooglevideoWS'))
  ok('ws-fake добавляет blob со сжатием', expandStrategy(args2!, { ...ctx2, youtubeWs: 'ws-fake' }).includes('--blob=gz:0x00000000'))
  ok('описание 2.x берётся из lua-desync', summarizeStrategy(expandStrategy(args2!, { ...ctx2, youtubeWs: 'off' })) === 'fake + multisplit', summarizeStrategy(expandStrategy(args2!, { ...ctx2, youtubeWs: 'off' })))
  const tg2 = withTelegramProfile(['--wf-tcp-out=80,443,2053', '--filter-tcp=443'], 'multisplit', 'C:\\lists\\', true)
  ok('Telegram 2.x дописывается в wf-tcp-out', tg2.includes('--wf-tcp-out=80,443,2053,80,443,5222'))
  ok('Telegram 2.x говорит на lua-диалекте', tg2.includes('--lua-desync=multisplit:pos=1') && !tg2.some((a) => a.startsWith('--dpi-desync')))
  ok('без wf-tcp-out профиль добавляет свой', withTelegramProfile(['--filter-tcp=443'], 'multisplit', 'L:\\', true).includes('--wf-tcp-out=80,443,5222'))

  console.log('\n▸ Порядок и подписи')
  const order = ['general (ALT10)', 'general', 'general (ALT2)', 'general (ALT)'].sort(compareStrategies)
  ok('ALT2 раньше ALT10', order.join('|') === 'general|general (ALT)|general (ALT2)|general (ALT10)', order.join(', '))
  ok('подпись стратегии', strategyLabel('general (FAKE TLS AUTO ALT2)') === 'FAKE TLS AUTO ALT2' && strategyLabel('general') === 'general')

  /* ─────────────────────────── списки ─────────────────────────── */

  console.log('\n▸ Свои списки')
  const doms = cleanList(['https://Example.com/path', 'bad domain', '^dns.google', 'example.com', '', 42, 'домен.рф'], 'domain')
  ok('домены почищены и без повторов', doms.join(',') === 'example.com,^dns.google,домен.рф', doms.join(', '))
  const ips = cleanList(['10.0.0.0/8', '1.2.3.4', 'nope', '2001:db8::/32', IPSET_PLACEHOLDER], 'ip')
  ok('адреса почищены, заглушка не пролезает', ips.join(',') === '10.0.0.0/8,1.2.3.4,2001:db8::/32', ips.join(', '))
  ok('ipset none — только заглушка', ipsetContent('none', ['1.1.1.1'], ['2.2.2.2']).join() === IPSET_PLACEHOLDER)
  ok('ipset any — пустой файл', ipsetContent('any', ['1.1.1.1'], []).length === 0)
  ok('ipset loaded — список и свои адреса', ipsetContent('loaded', ['1.1.1.1'], ['2.2.2.2']).join() === '1.1.1.1,2.2.2.2')
  ok('ipset loaded без адресов — не пустой', ipsetContent('loaded', [], []).join() === IPSET_PLACEHOLDER)

  /* ─────────────────────────── hosts ─────────────────────────── */

  console.log('\n▸ Файл hosts')
  const entries = ['149.154.167.220 web.telegram.org', '162.159.138.232 discord.com']
  const userHosts = '# мой hosts\r\n127.0.0.1 localhost\r\n1.2.3.4 web.telegram.org\r\n'
  const st0 = hostsStatus(userHosts, entries)
  ok('видно, чего не хватает, и устаревшую строку', st0.missing === 2 && st0.stale === 1 && !st0.managed, JSON.stringify(st0))
  const merged = mergeHosts(userHosts, entries)
  const st1 = hostsStatus(merged, entries)
  ok('после обновления актуален', st1.upToDate && st1.managed, JSON.stringify(st1))
  ok('строки пользователя на месте', merged.includes('127.0.0.1 localhost') && merged.includes('# мой hosts'))
  ok('старая строка для того же имени убрана', !merged.includes('1.2.3.4 web.telegram.org'))
  ok('повторное обновление ничего не множит', mergeHosts(merged, entries) === merged)
  const removed = removeHostsBlock(merged)
  ok('блок Prism убирается целиком', !removed.includes('discord.com') && removed.includes('127.0.0.1 localhost'))
  const allowed = [
    '149.154.167.220 web.telegram.org',
    '140.82.121.3 github.com',
    '146.75.22.132 raw.githubusercontent.com',
    '162.159.138.232 discord.com'
  ]
  const foreign = ['6.6.6.6 online.sberbank.ru', '6.6.6.6 update.microsoft.com', '6.6.6.6 evilgithub.com', '6.6.6.6 github.com.evil.ru']
  ok('Telegram, Discord и GitHub в hosts пускаются', allowed.every(hostsAllowed))
  ok('чужие домены и подделки под свои — нет', !foreign.some(hostsAllowed), foreign.filter(hostsAllowed).join(', '))

  /* ─────────────────────────── тест стратегий ─────────────────────────── */

  console.log('\n▸ Telegram MTProto')
  const original = ['--wf-tcp=443', '--wf-udp=443', '--filter-tcp=443', '--dpi-desync=fake']
  const tg = withTelegramProfile(original, 'multisplit', 'C:\\lists\\')
  ok('Telegram раньше общих профилей и только по ipset', tg.indexOf('--ipset=C:\\lists\\ipset-telegram.txt') < tg.indexOf('--new') && tg.indexOf('--new') < tg.lastIndexOf('--filter-tcp=443'))
  ok('порты MTProto захватываются независимо от игр', tg.includes('--wf-tcp=443,80,443,5222') && tg.includes('--dpi-desync-any-protocol=1'))
  ok('исключения IP соблюдаются', tg.includes('--ipset-exclude=C:\\lists\\ipset-exclude-user.txt'))
  ok('выключенный профиль сохраняет исходные аргументы', withTelegramProfile(original, 'off', '') === original)
  ok('альтернативный режим', withTelegramProfile(original, 'multidisorder', '').includes('--dpi-desync=multidisorder'))
  for (const mode of ['valid', 'wrong-nonce', 'garbage', 'close', 'stall'] as const) {
    const server = createTcpServer((socket) => {
      let request = Buffer.alloc(0)
      socket.on('error', () => {})
      socket.on('data', (data) => {
        request = Buffer.concat([request, data])
        if (request.length < 48) return
        if (mode === 'close') { socket.end(); return }
        if (mode === 'stall') return
        if (mode === 'garbage') { socket.end('HTTP/1.1 200 OK\r\n\r\n'); return }
        const reply = Buffer.alloc(88)
        reply.writeUInt32LE(84, 0)
        reply.writeUInt32LE(64, 20)
        reply.writeUInt32LE(0x05162463, 24)
        request.copy(reply, 28, 32, 48)
        if (mode === 'wrong-nonce') reply[28] ^= 1
        // Разбиваем ответ: TCP не гарантирует, что фрейм придёт целиком.
        socket.write(reply.subarray(0, 2))
        setTimeout(() => socket.end(reply.subarray(2)), 5)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const result = await mtprotoCheck('127.0.0.1', (server.address() as AddressInfo).port, 150)
    ok(`MTProto ${mode}`, result.ok === (mode === 'valid'), result.error)
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  console.log('\n▸ Итоги теста: DPI-чекеры')
  const res = (strategy: string, okN: number, pingOk: number, started = true): ZapretStrategyResult => ({
    strategy, started, ok: okN, error: 36 - okN, unsup: 0, blocked: 0, pingOk, pingFail: 4 - pingOk, targets: []
  })
  ok('лучшая — больше успехов', pickBest([res('a', 20, 4), res('b', 30, 1), res('c', 99, 4, false)]) === 'b')
  ok('ни одной рабочей — нет лучшей', pickBest([res('a', 0, 4)]) === undefined)
  ok('отчёт в формате утилиты сборки', formatReport('dpi', [res('general', 30, 4)], 'general').includes('Best strategy: general.bat'))

  console.log('\n▸ Итоги теста: доступность сервисов')
  const sv = (id: string, okN: number, total: number, ms = 300, any = false): ZapretServiceResult => ({
    id, ok: okN, total, ms: okN ? ms : undefined, status: serviceStatus(okN, total, any), error: okN < total ? 'таймаут' : undefined,
    checks: Array.from({ length: total }, (_, i) => ({ target: `${id}-${i}`, ok: i < okN, ms: i < okN ? ms : undefined, error: i < okN ? undefined : 'таймаут' }))
  })
  const withServices = (strategy: string, services: ZapretServiceResult[], started = true): ZapretStrategyResult => ({
    ...res(strategy, 0, 0, started), services, ok: services.reduce((a, x) => a + x.ok, 0)
  })
  ok('сервис: всё прошло — открывается', serviceStatus(3, 3) === 'ok')
  ok('сервис: часть — частично', serviceStatus(1, 3) === 'partial')
  ok('приложению Telegram хватит одного дата-центра', serviceStatus(1, 3, true) === 'ok')
  ok('сервис: ничего — не открывается', serviceStatus(0, 3) === 'fail')
  ok('каждый сервис из списка проверяется', TEST_SERVICES.every((x) => x.checks.length > 0) && TEST_SERVICES.some((x) => x.id === 'telegram-app'))
  const a = withServices('general (A)', [sv('youtube', 3, 3), sv('discord', 3, 3), sv('telegram-web', 0, 3)])
  const b = withServices('general (B)', [sv('youtube', 3, 3), sv('discord', 2, 3), sv('telegram-web', 3, 3)])
  const c = withServices('general (C)', [sv('youtube', 3, 3), sv('discord', 3, 3), sv('telegram-web', 3, 3)], false)
  ok('лучшая — больше открывшихся сервисов', pickBest([a, b, c]) === 'general (B)', pickBest([a, b, c]))
  const fast = withServices('general (F)', [sv('youtube', 3, 3, 100), sv('discord', 3, 3, 100)])
  const slow = withServices('general (S)', [sv('youtube', 3, 3, 900), sv('discord', 3, 3, 900)])
  ok('при равенстве — быстрее', pickBest([slow, fast]) === 'general (F)')
  ok('не открылось ничего — лучшей нет', pickBest([withServices('general (Z)', [sv('youtube', 0, 3)])]) === undefined)
  const report = formatServicesReport([sv('youtube', 0, 3)], [b], 'general (B)')
  ok('отчёт: без обхода, лучшая и подробности', report.includes('Без обхода: YouTube — нет') && report.includes('Лучшая стратегия: B') && report.includes('discord-2: нет — таймаут'))

  console.log('\n▸ Свои домены в тесте')
  const mine = userTestDomains(['rutracker.org', '^точно.рф', 'rutracker.org', '^rutracker.org', '.sub.example.net.', '10.0.0.1', '^'])
  ok('из своего списка — имена без повторов, `^` и IP', mine.map((d) => d.domain).join() === 'rutracker.org,точно.рф,sub.example.net', mine.map((d) => d.domain).join())
  ok('запись с `^` помнит, что поддомены не покрыты', mine.find((d) => d.domain === 'точно.рф')?.exact === true && mine.find((d) => d.domain === 'rutracker.org')?.exact === false)
  const own = userService('rutracker.org', 'www.rutracker.org')
  ok('свой домен — отдельный сервис под своим именем', isUserService(own.id) && !isUserService('youtube') && serviceName(own.id) === 'rutracker.org' && serviceName('youtube') === 'YouTube')
  ok('проверяется загрузкой с переходом по переадресации', own.checks.length === 1 && own.checks[0].kind === 'load' && own.checks[0].url === 'https://www.rutracker.org/' && own.checks[0].redirects === 3)
  // Обе стратегии открывают YouTube и Discord, свой домен — только вторая
  const noMine = withServices('general (N)', [sv('youtube', 3, 3, 100), sv('discord', 3, 3, 100), sv(own.id, 0, 1)])
  const withMine = withServices('general (M)', [sv('youtube', 3, 3, 900), sv('discord', 3, 3, 900), sv(own.id, 1, 1)])
  ok('лучшая — та, с которой открылся свой домен', pickBest([noMine, withMine]) === 'general (M)', pickBest([noMine, withMine]))
  const ownReport = formatServicesReport([sv(own.id, 0, 1)], [withMine], 'general (M)', { unresolved: ['нет.example'], skipped: 7 })
  ok(
    'отчёт: свой домен по имени, пропущенные — отдельно',
    ownReport.includes('Без обхода: rutracker.org — нет') && ownReport.includes('без адреса, не проверялись: нет.example') && ownReport.includes('не проверялись: 7')
  )

  /* Сайт, который с «/» отправляет дальше, а сама страница «замерзает» —
     ровно тот случай, ради которого проверка идёт по переадресации */
  const big = Buffer.alloc(50 * 1024, 'x')
  const web = createServer((req, res) => {
    const to = (location: string): void => void res.writeHead(302, { location }).end()
    if (req.url === '/') to('/page')
    else if (req.url === '/page') res.end(big)
    else if (req.url === '/frozen') to('/hang')
    else if (req.url === '/away') to(`http://localhost:${(web.address() as AddressInfo).port}/hang`)
    else if (req.url === '/loop') to('/loop')
    else if (req.url === '/junk') to('mailto:nobody@example.com')
    else res.write(Buffer.alloc(2048, 'x')) // /hang: два килобайта и тишина
  })
  await new Promise<void>((r) => web.listen(0, '127.0.0.1', r))
  const at = `http://127.0.0.1:${(web.address() as AddressInfo).port}`
  // Запас по времени — на медленную машину в CI: на «замёрзших» страницах проверка ждёт его целиком
  const follow = { redirects: 3, timeoutMs: 1500 }
  const page = await loadCheck(`${at}/`, follow)
  ok('переадресация пройдена, страница загружена', page.ok, page.error)
  const frozen = await loadCheck(`${at}/frozen`, follow)
  ok('страница за переадресацией замерзла — не открывается', !frozen.ok && frozen.error === 'застряло на 2 КБ', frozen.error)
  ok('без переходов та же ссылка считалась бы рабочей', (await loadCheck(`${at}/frozen`, { timeoutMs: follow.timeoutMs })).ok)
  const away = await loadCheck(`${at}/away`, follow)
  // Чем именно кончится — зависит от того, каким адресом система считает localhost; важно, что имя названо
  ok('споткнулись на другом имени — оно названо', !away.ok && !!away.error?.startsWith('localhost: '), away.error)
  ok('бесконечная переадресация не зацикливает', (await loadCheck(`${at}/loop`, follow)).ok)
  ok('переадресация не на сайт — ответ как есть', (await loadCheck(`${at}/junk`, follow)).ok)
  web.closeAllConnections()
  web.close()
  ok('адрес домена находится', (await siteHost('localhost')) === 'localhost')
  ok('нет адреса ни у домена, ни у www — проверять нечего', (await siteHost('prism-no-such-site.invalid')) === undefined)

  /* ─────────────────────────── установка сборки ─────────────────────────── */

  console.log('\n▸ Установка сборки из архива')
  const packFiles = (v: string, extra: Record<string, string> = {}): Record<string, string | Buffer> => ({
    [`zapret-discord-youtube-${v}/service.bat`]: `@echo off\r\nset "LOCAL_VERSION=${v}"\r\n`,
    [`zapret-discord-youtube-${v}/general.bat`]: BAT,
    [`zapret-discord-youtube-${v}/general (ALT2).bat`]: BAT.replace('multisplit', 'multidisorder'),
    [`zapret-discord-youtube-${v}/bin/winws.exe`]: 'MZ',
    [`zapret-discord-youtube-${v}/bin/WinDivert.dll`]: 'x',
    [`zapret-discord-youtube-${v}/bin/WinDivert64.sys`]: 'x',
    [`zapret-discord-youtube-${v}/bin/cygwin1.dll`]: 'x',
    [`zapret-discord-youtube-${v}/bin/stun.bin`]: 'STUN',
    [`zapret-discord-youtube-${v}/bin/quic_initial_www_google_com.bin`]: 'QUIC',
    [`zapret-discord-youtube-${v}/bin/ACTIVE_GAME_UDP.bin`]: 'STUN',
    [`zapret-discord-youtube-${v}/lists/list-general.txt`]: 'discord.com\r\n',
    [`zapret-discord-youtube-${v}/lists/list-google.txt`]: 'youtube.com\r\n',
    [`zapret-discord-youtube-${v}/lists/list-exclude.txt`]: 'ya.ru\r\n',
    [`zapret-discord-youtube-${v}/lists/ipset-exclude.txt`]: '10.0.0.0/8\r\n',
    [`zapret-discord-youtube-${v}/lists/ipset-all.txt`]: `${IPSET_PLACEHOLDER}\r\n`,
    [`zapret-discord-youtube-${v}/lists/ipset-all.txt.backup`]: '1.1.1.0/24\r\n8.8.8.0/24\r\n',
    ...extra
  })

  const work = mkdtempSync(join(tmpdir(), 'prism-zapret-zip-'))
  const arc = unzip(zip({ 'a.txt': 'привет', 'dir/b.bin': Buffer.from([0, 1, 2]) }))
  ok('распаковка zip', arc.get('a.txt')?.toString() === 'привет' && arc.get('dir/b.bin')?.length === 3)
  /* zip-бомба: 16 МБ нулей, а в центральном каталоге записано «16 байт».
     Без потолка inflate развернул бы всё и лишь потом сверил бы размер */
  const bomb = zip({ 'zeros.bin': Buffer.alloc(16 * 1024 * 1024) })
  const cd = bomb.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  bomb.writeUInt32LE(16, cd + 24)
  let bombErr = ''
  try {
    unzip(bomb)
  } catch (e) {
    bombErr = (e as Error).message
  }
  ok('zip-бомба с заниженным размером отвергнута', bombErr === 'Архив повреждён', bombErr || 'распаковалась')

  store.load()
  const good = join(work, 'good.zip')
  writeFileSync(good, zip(packFiles('9.9.1', { 'zapret-discord-youtube-9.9.1/../../evil.txt': 'x', 'zapret-discord-youtube-9.9.1/bin/sub/deep.exe': 'x' })))
  await zapret.installFromFile(good)
  let s = zapret.getState()
  ok('сборка установлена', s.pack?.version === '9.9.1', s.pack?.version)
  ok('стратегии прочитаны', s.pack?.strategies.map((x) => x.label).join() === 'general,ALT2')
  ok('активный фейк узнан по содержимому', s.pack?.defaultFakeGame === 'stun', s.pack?.defaultFakeGame)
  ok('ipset из .backup, раз в основном заглушка', s.pack?.lists.ipset === 2, String(s.pack?.lists.ipset))
  ok('опасные имена из архива не распакованы', !existsSync(join(zapretPaths.root, 'evil.txt')) && !existsSync(join(zapretPaths.packs, '9.9.1', 'bin', 'sub')))

  const bad = join(work, 'bad.zip')
  writeFileSync(bad, zip({ 'x/service.bat': 'set "LOCAL_VERSION=1.0"', 'x/general.bat': BAT }))
  let err = ''
  await zapret.installFromFile(bad).catch((e: Error) => (err = e.message))
  ok('неполная сборка отвергнута', /нет bin/.test(err), err)
  ok('прежняя сборка осталась активной', zapret.getState().pack?.version === '9.9.1')

  writeFileSync(good, zip(packFiles('9.9.2')))
  await zapret.installFromFile(good)
  // точного «только 9.9.2» не требуем: на живой машине в packs может лежать рабочая сборка пользователя
  const packsAfter = readdirSync(zapretPaths.packs)
  ok('новая версия заменила старую', zapret.getState().pack?.version === '9.9.2' && packsAfter.includes('9.9.2') && !packsAfter.includes('9.9.1'), packsAfter.join(','))

  console.log('\n▸ Рабочие списки')
  const run = join(work, 'run')
  const internal = zapret as unknown as {
    pack: unknown
    materialize: (dir: string, pack: unknown, cfg: typeof DEFAULT_ZAPRET, mode?: string) => void
    args: (pack: unknown, id: string, cfg: typeof DEFAULT_ZAPRET, dir: string) => string[]
    userServices: (cfg: typeof DEFAULT_ZAPRET, t: { unresolved?: string[]; skipped?: number }) => Promise<{ id: string }[]>
  }
  const cfg = { ...DEFAULT_ZAPRET, ipsetMode: 'loaded' as const, lists: { ...DEFAULT_ZAPRET.lists, ipset: ['5.5.5.5'], general: ['мой.example'] } }
  internal.materialize(run, internal.pack, cfg)
  const rd = (f: string): string => readFileSync(join(run, f), 'utf8')
  const general = (): string[] => rd('list-general-user.txt').trim().split(/\r?\n/)
  ok('домены Prism и свои — в одном списке', EXTRA_DOMAINS.every((d) => general().includes(d)) && general().includes('мой.example'), general().join(', '))
  internal.materialize(run, internal.pack, { ...cfg, extraDomains: false })
  ok('переключатель выключен — только свои домены', general().join(',') === 'мой.example', general().join(', '))
  internal.materialize(run, internal.pack, { ...cfg, extraDomains: false, lists: { ...cfg.lists, general: [] } })
  ok('пустой свой список — не пустой файл', rd('list-general-user.txt').includes('domain.example.abc'))
  internal.materialize(run, internal.pack, cfg)
  ok('ipset по списку со своими адресами', rd('ipset-all.txt') === '1.1.1.0/24\r\n8.8.8.0/24\r\n5.5.5.5\r\n', JSON.stringify(rd('ipset-all.txt')))
  internal.materialize(run, internal.pack, cfg, 'any')
  ok('ipset any — ноль байт', rd('ipset-all.txt') === '')
  // Свой список в hostlist остаётся в любом случае — переключатель убирает его только из теста
  const quiet: { unresolved?: string[]; skipped?: number } = {}
  const skippedOwn = await internal.userServices({ ...cfg, testOwnDomains: false, lists: { ...cfg.lists, general: ['localhost'] } }, quiet)
  ok('«не проверять свои домены» — в тесте их нет', DEFAULT_ZAPRET.testOwnDomains && skippedOwn.length === 0 && !quiet.unresolved && !quiet.skipped)
  const checkedOwn = await internal.userServices({ ...cfg, lists: { ...cfg.lists, general: ['localhost'] } }, quiet)
  ok('по умолчанию свои домены в тесте есть', checkedOwn.map((x) => x.id).join() === 'user:localhost', checkedOwn.map((x) => x.id).join())
  ok('отдельный ipset Telegram материализован', TELEGRAM_CIDRS.every((cidr) => rd('ipset-telegram.txt').includes(cidr)))
  const argv = internal.args(internal.pack, 'general', cfg, run)
  ok('аргументы ссылаются на рабочие списки', argv.includes(`--hostlist=${join(run, 'list-general.txt')}`))

  /* Тот же путь установки для формата 2.x: winws2.exe и папка lua */
  console.log('\n▸ Установка сборки 2.x')
  const packFiles2 = (v: string, extra: Record<string, string> = {}, noLua = false): Record<string, string | Buffer> => {
    const files: Record<string, string | Buffer> = {
      [`zapret-discord-youtube-${v}/service.bat`]: `@echo off\r\nset "LOCAL_VERSION=${v}"\r\n`,
      [`zapret-discord-youtube-${v}/general.bat`]: BAT2,
      [`zapret-discord-youtube-${v}/bin/winws2.exe`]: 'MZ',
      [`zapret-discord-youtube-${v}/bin/WinDivert.dll`]: 'x',
      [`zapret-discord-youtube-${v}/bin/WinDivert64.sys`]: 'x',
      [`zapret-discord-youtube-${v}/bin/cygwin1.dll`]: 'x',
      [`zapret-discord-youtube-${v}/bin/stun2.bin`]: 'STUN',
      [`zapret-discord-youtube-${v}/bin/quic_initial_www_google_com.bin`]: 'QUIC',
      [`zapret-discord-youtube-${v}/bin/ACTIVE_DISCORD_UDP.bin`]: 'QUIC',
      [`zapret-discord-youtube-${v}/bin/ACTIVE_GAME_UDP.bin`]: 'STUN',
      [`zapret-discord-youtube-${v}/lua/blobs.lua`]: 'local blobs = {\n\tACTIVE_DISCORD = "ACTIVE_DISCORD_UDP.bin",\n\tACTIVE_GAME = "ACTIVE_GAME_UDP.bin",\n\tquic_google = "quic_initial_www_google_com.bin",\n\tstun2 = "stun2.bin",\n}\n',
      [`zapret-discord-youtube-${v}/lua/wssize-retry.lua`]: 'x',
      [`zapret-discord-youtube-${v}/lists/list-general.txt`]: 'discord.com\r\n',
      [`zapret-discord-youtube-${v}/lists/list-google.txt`]: 'youtube.com\r\n',
      [`zapret-discord-youtube-${v}/lists/list-exclude.txt`]: 'ya.ru\r\n',
      [`zapret-discord-youtube-${v}/lists/ipset-exclude.txt`]: '10.0.0.0/8\r\n',
      [`zapret-discord-youtube-${v}/lists/ipset-all.txt`]: `${IPSET_PLACEHOLDER}\r\n`
    }
    if (noLua) for (const k of Object.keys(files)) if (k.includes('/lua/')) delete files[k]
    return { ...files, ...extra }
  }
  const v2zip = join(work, 'v2.zip')
  writeFileSync(v2zip, zip(packFiles2('8.8.8')))
  await zapret.installFromFile(v2zip)
  s = zapret.getState()
  ok('сборка 2.x установлена и помечена v2', s.pack?.version === '8.8.8' && s.pack?.v2 === true, s.pack?.version)
  ok('lua распакована', existsSync(join(zapretPaths.packs, '8.8.8', 'lua', 'blobs.lua')))
  ok('активный фейк 2.x узнан', s.pack?.defaultFakeDiscord === 'quic_initial_www_google_com', s.pack?.defaultFakeDiscord)
  let err2 = ''
  writeFileSync(v2zip, zip(packFiles2('8.8.9', {}, true)))
  await zapret.installFromFile(v2zip).catch((e: Error) => (err2 = e.message))
  ok('2.x без папки lua отвергнута', /lua/.test(err2), err2 || 'прошла')
  let err3 = ''
  writeFileSync(v2zip, zip({ 'x/service.bat': 'set "LOCAL_VERSION=2.1"', 'x/general.bat': BAT2 }))
  await zapret.installFromFile(v2zip).catch((e: Error) => (err3 = e.message))
  ok('без обоих winws — отказ', /winws/.test(err3), err3 || 'прошла')

  const argv2 = internal.args(internal.pack, 'general', { ...DEFAULT_ZAPRET, fakeGame: 'stun2' }, run)
  ok('аргументы 2.x развёрнуты', argv2.includes(`--lua-init=@${join(zapretPaths.packs, '8.8.8', 'lua', 'blobs.lua')}`) && argv2.includes('--lua-desync=fake:blob=ACTIVE_DISCORD:repeats=6'))
  ok('фейк 2.x подменён по blobs.lua', argv2.some((x) => x.startsWith('--lua-desync=fake:blob=stun2')), argv2.filter((x) => x.includes('blob=')).join(' '))
  ok('WS 2.x включён по умолчанию', argv2.includes('--name=GooglevideoWS'))

  /* ─────────────────────────── настоящий релиз ─────────────────────────── */

  console.log('\n▸ Последний релиз Flowseal/zapret-discord-youtube')
  try {
    const api = await fetch('https://api.github.com/repos/Flowseal/zapret-discord-youtube/releases/latest', {
      headers: { 'user-agent': 'Prism-test', accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(20000)
    })
    if (!api.ok) throw new Error(`GitHub ответил ${api.status}`)
    const rel = (await api.json()) as { tag_name: string; assets: { name: string; browser_download_url: string; digest?: string }[] }
    const asset = rel.assets.find((a) => a.name.endsWith('.zip'))!
    // редирект github.com/…/download → release-assets.githubusercontent.com тоже любят DPI — берём с ускорителей при нужде
    const buf = await fetchFirst([asset.browser_download_url, ...GITHUB_ACCELERATORS.map((m) => m + asset.browser_download_url)], { timeoutMs: 120000, maxBytes: 64 * 1024 * 1024 })
    const digest = asset.digest?.replace(/^sha256:/, '')
    ok(`контрольная сумма ${rel.tag_name} сходится с GitHub`, !!digest && createHash('sha256').update(buf).digest('hex') === digest)

    const file = join(work, 'real.zip')
    writeFileSync(file, buf)
    await zapret.installFromFile(file)
    s = zapret.getState()
    ok('версия прочитана из service.bat', s.pack?.version === rel.tag_name, s.pack?.version)
    ok('стратегии разобраны', (s.pack?.strategies.length ?? 0) >= 10, `${s.pack?.strategies.length} шт.`)
    ok('у фейков есть активные по умолчанию', !!s.pack?.defaultFakeDiscord && !!s.pack?.defaultFakeGame, `${s.pack?.defaultFakeDiscord}, ${s.pack?.defaultFakeGame}`)
    ok('IPSet не пустой', (s.pack?.lists.ipset ?? 0) > 1000, String(s.pack?.lists.ipset))
    if (s.pack?.v2) ok('2.x привезла папку lua', existsSync(join(zapretPaths.packs, s.pack.version, 'lua', 'blobs.lua')))

    internal.materialize(run, internal.pack, DEFAULT_ZAPRET)
    const broken: string[] = []
    const binExe = join(zapretPaths.packs, s.pack!.version, 'bin', s.pack!.v2 ? 'winws2.exe' : 'winws.exe')
    for (const st of s.pack!.strategies) {
      for (const gameFilter of ['off', 'all'] as const) {
        try {
          const a = internal.args(internal.pack, st.id, { ...DEFAULT_ZAPRET, gameFilter, fakeDiscord: s.pack!.fakes[0] }, run)
          // Каждый файл, на который ссылается стратегия, должен существовать ('@' — синтаксис lua-init)
          for (const x of a) {
            const f = x.match(/=@?(.+\.(?:bin|txt|lua))$/)?.[1]
            if (f && !existsSync(f)) broken.push(`${st.label}: ${f}`)
          }
          if (a.some((x) => !x.startsWith('--'))) broken.push(`${st.label}: аргумент без --`)
          if (process.platform === 'win32') {
            for (const telegramMode of ['off', 'multisplit', 'multidisorder'] as const) {
              const args = internal.args(internal.pack, st.id, { ...DEFAULT_ZAPRET, gameFilter, telegramMode }, run)
              let checked = spawnSync(binExe, ['--dry-run', ...args], { timeout: 10000, windowsHide: true, encoding: 'utf8', cwd: dirname(binExe) })
              /* 0xC0000142 — Windows не дал инициализировать процесс (бывает при
                 плотной спалке spawn на CI). Это не про аргументы: пробуем ещё раз */
              if (checked.status === 0xc0000142 && !checked.stderr && !checked.stdout)
                checked = spawnSync(binExe, ['--dry-run', ...args], { timeout: 10000, windowsHide: true, encoding: 'utf8', cwd: dirname(binExe) })
              if (checked.status !== 0) broken.push(`${st.label}/${telegramMode}: ${checked.error?.message ?? checked.stderr ?? checked.stdout ?? `код 0x${(checked.status >>> 0).toString(16)}`}`)
            }
          }
        } catch (e) {
          broken.push(`${st.label}: ${(e as Error).message}`)
        }
      }
    }
    ok('все стратегии собираются в аргументы, файлы на месте', broken.length === 0, broken.slice(0, 3).join('; '))

    if (process.platform === 'win32') {
      /* В 1.6.0 повторная настройка прав оставляла файлы сборки с пустым
         списком доступа, и winws не запускался даже от администратора */
      console.log('\n▸ Windows: winws запускается после повторного запуска Prism')
      const again = spawnSync(process.execPath, [process.argv[1]], {
        env: { ...process.env, ZAPRET_TEST_REOPEN: '1' },
        encoding: 'utf8',
        timeout: 120_000
      })
      ok('повторный запуск прошёл', again.status === 0, `${again.stderr ?? ''}`.trim().split('\n')[0])
      const r = spawnSync(binExe, ['--help'], { timeout: 3000, windowsHide: true })
      const code = (r.error as NodeJS.ErrnoException | undefined)?.code
      ok('winws запускается', code !== 'EPERM' && code !== 'EACCES', code ?? 'без ошибок запуска')
    }
  } catch (e) {
    console.log(`  ⚠ пропущено: ${(e as Error).message}`)
  }

  console.log(`\n${fail === 0 ? '✅' : '❌'} итог: ${pass} ок, ${fail} провалено`)
  process.exit(fail === 0 ? 0 : 1)
}

void main()
