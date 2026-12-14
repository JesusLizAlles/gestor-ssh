// Módulo PHP: versiones instaladas, pools de PHP-FPM con su memoria real y qué PHP usa cada web (y su cron).
// Tipos que comparten los dos procesos y analizadores de la salida de los scripts (líneas separadas por tabuladores:
// las restricciones de composer y la configuración de Apache llevan «|»).

/** SAPI de PHP con configuración propia en Debian/Ubuntu (/etc/php/X.Y/<sapi>). */
export type PhpSapi = 'cli' | 'fpm' | 'apache2'

/** Ajustes de php.ini que se comparan entre versiones y SAPI. */
export const PHP_INI_KEYS = [
  'memory_limit',
  'upload_max_filesize',
  'post_max_size',
  'max_execution_time',
  'max_input_vars',
  'date.timezone',
  'display_errors',
  'opcache.enable',
  'opcache.memory_consumption',
  'opcache.interned_strings_buffer',
  'opcache.max_accelerated_files',
  'opcache.validate_timestamps'
] as const

export interface PhpSapiInfo {
  sapi: PhpSapi
  /** Valor configurado de cada ajuste (vacío si no tiene). Null si no se pudo leer (no está el CLI de esa versión). */
  ini: Record<string, string> | null
  /** Extensiones cargadas, en minúsculas y ordenadas. Null si no se pudo leer. */
  extensions: string[] | null
}

export interface PhpVersionInfo {
  /** Rama: «8.2». */
  version: string
  /** Versión completa del CLI: «8.2.36». */
  full: string | null
  cli: boolean
  /** PHP-FPM instalado: su servicio y estado. */
  fpm: { service: string; active: string; enabled: string } | null
  /** Módulo de Apache (mod_php) instalado y si está activo. */
  apache: { enabled: boolean } | null
  sapis: PhpSapiInfo[]
}

export interface PhpOverview {
  installed: boolean
  /** Versión a la que apunta `php` (la que usan los cron que llaman a `php` a secas). */
  defaultCli: string | null
  /** debian = /etc/php/X.Y (varias versiones a la vez); other = un solo PHP. */
  layout: 'debian' | 'other'
  versions: PhpVersionInfo[]
}

export interface MemoryStats {
  /** Kilobytes. */
  total: number
  average: number
  max: number
}

export interface PhpPool {
  /** Rama de PHP (null si el pool no está en /etc/php/X.Y). */
  version: string | null
  name: string
  file: string
  listen: string
  user: string
  group: string
  pm: string
  maxChildren: number | null
  startServers: number | null
  minSpareServers: number | null
  maxSpareServers: number | null
  maxRequests: number | null
  idleTimeout: string | null
  /** php_admin_value[…] y php_value[…] del pool. */
  phpSettings: Record<string, string>
  /** Procesos hijos vivos. */
  processes: number
  rss: MemoryStats | null
  /** Memoria proporcional (PSS): descuenta lo compartido (opcache, librerías). Solo con sudo. */
  pss: MemoryStats | null
  /** Avisos «server reached pm.max_children» de las últimas 24 h del registro. */
  maxChildrenReached24h: number
  lastMaxChildrenAt: string | null
  /** Otros avisos (WARNING/ERROR) del pool en las últimas 24 h. */
  warnings24h: number
}

export interface PhpFpmMaster {
  version: string | null
  pid: number
  config: string
  uptimeSeconds: number
  rssKb: number
}

export interface PhpFpmLog {
  version: string | null
  path: string
  /** Sin permiso para leerlo (hace falta sudo). */
  denied: boolean
  /** Últimas líneas con WARNING o ERROR. */
  lines: string[]
}

export interface PhpPools {
  pools: PhpPool[]
  masters: PhpFpmMaster[]
  logs: PhpFpmLog[]
  /** No se pudo leer la memoria PSS (falta sudo): se usa la RSS, que cuenta lo compartido en cada proceso. */
  pssUnavailable: boolean
}

export type PhpHandler =
  | { kind: 'mod_php'; version: string }
  | { kind: 'fpm'; version: string | null; pool: string | null; target: string }
  | { kind: 'none' }

export type PhpAppKind = 'laravel' | 'composer' | 'wordpress' | 'php' | 'static' | 'missing'

export interface PhpApp {
  kind: PhpAppKind
  /** Carpeta del proyecto (la de composer.json: la superior de public/). */
  root: string
  /** «Laravel 12.49.0», «WordPress 6.2.16». */
  framework: string | null
  /** `require.php` de composer.json. */
  requirePhp: string | null
  /** `config.platform.php` de composer.json (fija la versión con la que composer resuelve). */
  platformPhp: string | null
}

export interface PhpCron {
  /** Usuario del crontab o fichero de /etc/cron.d. */
  source: string
  line: string
  binary: string
  version: string | null
}

export interface PhpSite {
  name: string
  aliases: string[]
  ports: string[]
  files: string[]
  documentRoot: string | null
  handler: PhpHandler
  app: PhpApp | null
  crons: PhpCron[]
  /** La versión con la que corre (rama) y la completa si se conoce. */
  version: string | null
  fullVersion: string | null
  warnings: string[]
}

export interface PhpSites {
  sites: PhpSite[]
  defaultCli: string | null
  /** Versiones de mod_php activas en Apache. */
  modPhp: string[]
  /** a2enconf phpX.Y-fpm: todas las webs sin manejador propio van a ese FPM. */
  globalFpm: { version: string; target: string } | null
  /** No se pudieron leer los crontab de los usuarios (falta sudo). */
  cronUnavailable: boolean
}

// ── Utilidades ─────────────────────────────────────────────────────────────

/** Filas `tipo<TAB>campo<TAB>…`. */
function rows(output: string): string[][] {
  return output
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => line.split('\t'))
}

const branchOf = (path: string): string | null => /\/(?:php)?(\d+\.\d+)(?:[/-]|$)/.exec(path)?.[1] ?? null
const toInt = (value: string | undefined): number | null => (value !== undefined && /^\d+$/.test(value.trim()) ? Number(value.trim()) : null)

function memory(values: number[]): MemoryStats | null {
  if (!values.length) return null
  const total = values.reduce((a, b) => a + b, 0)
  return { total, average: Math.round(total / values.length), max: Math.max(...values) }
}

// ── Versiones ──────────────────────────────────────────────────────────────

export function parsePhpOverview(output: string): PhpOverview {
  const versions = new Map<string, PhpVersionInfo>()
  const get = (v: string) => {
    let info = versions.get(v)
    if (!info) versions.set(v, (info = { version: v, full: null, cli: false, fpm: null, apache: null, sapis: [] }))
    return info
  }
  let defaultCli: string | null = null
  let generic = false

  for (const [kind, ...f] of rows(output)) {
    if (kind === 'default') defaultCli = branchOf(f[0] ?? '')
    else if (kind === 'generic') generic = true
    else if (kind === 'version' && f[0]) get(f[0])
    else if (kind === 'cli' && f[0]) Object.assign(get(f[0]), { cli: true, full: f[1] || null })
    else if (kind === 'fpm' && f[0]) get(f[0]).fpm = { service: f[3] || `php${f[0]}-fpm`, active: f[1] || 'unknown', enabled: f[2] || '' }
    else if (kind === 'apache' && f[0]) get(f[0]).apache = { enabled: f[1] === '1' }
    else if (kind === 'sapi' && f[0] && f[1]) get(f[0]).sapis.push({ sapi: f[1] as PhpSapi, ini: null, extensions: null })
    else if (kind === 'val' && f[0] && f[1]) {
      const sapi = get(f[0]).sapis.find((s) => s.sapi === f[1])
      if (!sapi) continue
      if (f[2] === 'ini' && f[3]) (sapi.ini ??= {})[f[3]] = f[4] ?? ''
      else if (f[2] === 'ext') {
        sapi.extensions = (f[3] ?? '')
          .split(',')
          .map((e) => e.trim())
          .filter(Boolean)
          .sort()
      }
    }
  }
  // En un servidor con un solo PHP sin «php» genérico, la versión por defecto es esa.
  if (!defaultCli && generic) defaultCli = [...versions.keys()][0] ?? null
  const list = [...versions.values()].sort((a, b) => compareVersions(a.version, b.version))
  return { installed: list.length > 0, defaultCli, layout: generic ? 'other' : 'debian', versions: list }
}

// ── Pools de PHP-FPM ───────────────────────────────────────────────────────

const MONTHS: Record<string, number> = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 }

/** «14-Dec-2026 10:11:12» (formato de los registros de PHP-FPM) → milisegundos, sin zona (los dos lados son del servidor). */
export function parseFpmDate(text: string): number | null {
  const m = /^(\d{1,2})-([A-Z][a-z]{2})-(\d{4}) (\d{2}):(\d{2}):(\d{2})/.exec(text.trim())
  if (!m || MONTHS[m[2]!] === undefined) return null
  return Date.UTC(Number(m[3]), MONTHS[m[2]!]!, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]))
}

interface PoolConfig {
  name: string
  file: string
  version: string | null
  settings: Map<string, string>
}

/** Secciones [pool] de los ficheros de pool.d (líneas `cfg<TAB>fichero<TAB>línea`, sin comentarios). */
function parsePoolConfigs(lines: string[][]): PoolConfig[] {
  const pools: PoolConfig[] = []
  let current: PoolConfig | null = null
  for (const [, file = '', ...rest] of lines) {
    const line = rest.join('\t').trim()
    const section = /^\[([^\]]+)\]$/.exec(line)
    if (section) {
      current = section[1] === 'global' ? null : { name: section[1]!, file, version: branchOf(file), settings: new Map() }
      if (current) pools.push(current)
      continue
    }
    if (!current || current.file !== file) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const value = line
      .slice(eq + 1)
      .trim()
      .replace(/^"(.*)"$/, '$1')
    current.settings.set(line.slice(0, eq).trim(), value)
  }
  return pools
}

export function parsePhpPools(output: string): PhpPools {
  const all = rows(output)
  const now = parseFpmDate(all.find((r) => r[0] === 'now')?.[1] ?? '')
  const configs = parsePoolConfigs(all.filter((r) => r[0] === 'cfg'))

  // Procesos: el maestro dice su configuración (y de ahí la versión); los hijos, su pool.
  const masters: PhpFpmMaster[] = []
  const children: { ppid: number; pool: string; rss: number; pss: number | null }[] = []
  for (const [kind, pid, ppid, rss, pss, etimes, ...args] of all) {
    if (kind !== 'proc') continue
    const title = args.join('\t')
    const master = /master process \(([^)]+)\)/.exec(title)
    if (master) {
      masters.push({ version: branchOf(master[1]!), pid: Number(pid), config: master[1]!, uptimeSeconds: Number(etimes) || 0, rssKb: Number(rss) || 0 })
      continue
    }
    const pool = /: pool (\S+)/.exec(title)
    if (pool) children.push({ ppid: Number(ppid), pool: pool[1]!, rss: Number(rss) || 0, pss: toInt(pss) })
  }
  const versionOfMaster = new Map(masters.map((m) => [m.pid, m.version]))

  // Registros: avisos de las últimas 24 h por versión y pool.
  const logs = new Map<string, PhpFpmLog>()
  for (const [kind, path = '', ...rest] of all) {
    if (kind === 'log' || kind === 'logdenied') {
      logs.set(path, { version: branchOf(path), path, denied: kind === 'logdenied', lines: [] })
    } else if (kind === 'logline') logs.get(path)?.lines.push(rest.join('\t'))
  }
  const recent = (line: string): boolean => {
    const at = parseFpmDate(line.replace(/^\[/, ''))
    return now !== null && at !== null && now - at <= 24 * 3600 * 1000 && now >= at
  }

  const pools: PhpPool[] = configs.map((c) => {
    const s = c.settings
    const listen = (s.get('listen') ?? '').replace(/\$pool/g, c.name)
    const mine = children.filter((p) => p.pool === c.name && versionOfMaster.get(p.ppid) === c.version)
    const pss = mine.map((p) => p.pss)
    let reached = 0
    let last: string | null = null
    let warnings = 0
    for (const log of logs.values()) {
      if (log.version !== c.version) continue
      for (const line of log.lines) {
        if (!line.includes(`[pool ${c.name}]`) || !recent(line)) continue
        if (/max_children/.test(line)) {
          reached++
          last = /^\[([^\]]+)\]/.exec(line)?.[1] ?? last
        } else warnings++
      }
    }
    const phpSettings: Record<string, string> = {}
    for (const [key, value] of s) {
      const m = /^php_(?:admin_)?(?:value|flag)\[(.+)\]$/.exec(key)
      if (m) phpSettings[m[1]!] = value
    }
    return {
      version: c.version,
      name: c.name,
      file: c.file,
      listen,
      user: s.get('user') ?? '',
      group: s.get('group') ?? '',
      pm: s.get('pm') ?? '',
      maxChildren: toInt(s.get('pm.max_children')),
      startServers: toInt(s.get('pm.start_servers')),
      minSpareServers: toInt(s.get('pm.min_spare_servers')),
      maxSpareServers: toInt(s.get('pm.max_spare_servers')),
      maxRequests: toInt(s.get('pm.max_requests')),
      idleTimeout: s.get('pm.process_idle_timeout') ?? null,
      phpSettings,
      processes: mine.length,
      rss: memory(mine.map((p) => p.rss)),
      pss: pss.every((v) => v !== null) ? memory(pss as number[]) : null,
      maxChildrenReached24h: reached,
      lastMaxChildrenAt: last,
      warnings24h: warnings
    }
  })
  pools.sort((a, b) => compareVersions(a.version ?? '', b.version ?? '') || a.name.localeCompare(b.name))
  return {
    pools,
    masters,
    logs: [...logs.values()].map((l) => ({ ...l, lines: l.lines.slice(-100) })),
    pssUnavailable: children.some((p) => p.pss === null)
  }
}

// ── Restricciones de versión de composer ───────────────────────────────────

type Triple = [number, number, number]

function triple(text: string): Triple | null {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(text.trim())
  return m ? [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)] : null
}

function compareTriples(a: Triple, b: Triple): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}

/** Compara «8.10» con «8.2» como versiones, no como texto. */
export function compareVersions(a: string, b: string): number {
  const x = triple(a)
  const y = triple(b)
  if (!x || !y) return a.localeCompare(b)
  return compareTriples(x, y)
}

/** Una pieza de una restricción: true/false, o null si no se entiende. */
function atomMatches(v: Triple, raw: string): boolean | null {
  const atom = raw.replace(/@[a-z]+$/i, '').trim()
  if (atom === '*' || atom === '') return true
  const wildcard = /^v?(\d+)(?:\.(\d+))?\.\*$/.exec(atom)
  if (wildcard) {
    const major = Number(wildcard[1])
    const minor = wildcard[2] === undefined ? null : Number(wildcard[2])
    return v[0] === major && (minor === null || v[1] === minor)
  }
  const m = /^(\^|~|>=|<=|>|<|!=|==|=)?\s*(v?\d+(?:\.\d+){0,2})$/.exec(atom)
  if (!m) return null
  const op = m[1] ?? '='
  const parts = m[2]!.replace(/^v/, '').split('.').length
  const t = triple(m[2]!)!
  const c = compareTriples(v, t)
  switch (op) {
    case '^': {
      const upper: Triple = t[0] > 0 ? [t[0] + 1, 0, 0] : t[1] > 0 ? [0, t[1] + 1, 0] : [0, 0, t[2] + 1]
      return c >= 0 && compareTriples(v, upper) < 0
    }
    case '~': {
      const upper: Triple = parts >= 3 ? [t[0], t[1] + 1, 0] : [t[0] + 1, 0, 0]
      return c >= 0 && compareTriples(v, upper) < 0
    }
    case '>=':
      return c >= 0
    case '<=':
      return c <= 0
    case '>':
      return c > 0
    case '<':
      return c < 0
    case '!=':
      return c !== 0
    default:
      // «8.2» exacto: solo se comparan las partes escritas.
      return v.slice(0, parts).every((n, i) => n === t[i])
  }
}

/**
 * ¿Cumple `version` («8.2.36» u «8.2») la restricción de composer (`^8.2`, `^7.3|^8.0`, `>=8.1 <8.4`, `8.2.*`…)?
 * Null si la restricción no se entiende.
 */
export function satisfiesPhp(version: string, constraint: string): boolean | null {
  const v = triple(version)
  if (!v || !constraint.trim()) return null
  let unknown = false
  for (const alternative of constraint.split(/\s*\|\|?\s*/)) {
    const range = /^(\S+)\s+-\s+(\S+)$/.exec(alternative.trim())
    const atoms = range ? [`>=${range[1]}`, `<=${range[2]}`] : alternative.trim().split(/\s*,\s*|\s+/)
    let all = true
    for (const atom of atoms) {
      const ok = atomMatches(v, atom)
      if (ok === null) unknown = true
      if (ok !== true) {
        all = false
        break
      }
    }
    if (all) return true
  }
  return unknown ? null : false
}

// ── Webs de Apache y qué PHP usan ──────────────────────────────────────────

interface VhostBlock {
  file: string
  ports: string[]
  serverName: string | null
  aliases: string[]
  documentRoot: string | null
  /** Destino de PHP-FPM (socket o host:puerto) si el vhost manda PHP a FPM. */
  fpmTarget: string | null
  /** SetHandler application/x-httpd-php explícito. */
  modPhp: boolean
}

const unquote = (value: string) => value.trim().replace(/^"(.*)"$/, '$1')

/** Destino FastCGI de un SetHandler o ProxyPassMatch: ruta del socket o host:puerto. */
export function fcgiTarget(value: string): string | null {
  const socket = /unix:(\/[^|"\s]+)\|fcgi:/i.exec(value)
  if (socket) return socket[1]!
  const tcp = /fcgi:\/\/([^/"\s]+)/i.exec(value)
  return tcp ? tcp[1]! : null
}

function parseVhosts(lines: string[][]): VhostBlock[] {
  const blocks: VhostBlock[] = []
  let current: VhostBlock | null = null
  for (const [, file = '', ...rest] of lines) {
    const line = rest.join('\t').trim()
    const open = /^<VirtualHost\s+([^>]+)>/i.exec(line)
    if (open) {
      const ports = open[1]!
        .split(/\s+/)
        .map((addr) => /:(\d+)$/.exec(addr)?.[1] ?? '')
        .filter(Boolean)
      current = { file, ports, serverName: null, aliases: [], documentRoot: null, fpmTarget: null, modPhp: false }
      blocks.push(current)
      continue
    }
    if (/^<\/VirtualHost>/i.test(line)) {
      current = null
      continue
    }
    if (!current || current.file !== file) continue
    const [directive = '', ...args] = line.split(/\s+/)
    const value = args.join(' ')
    switch (directive.toLowerCase()) {
      case 'servername':
        current.serverName = unquote(value).replace(/:\d+$/, '').toLowerCase()
        break
      case 'serveralias':
        current.aliases.push(...args.map((a) => unquote(a).toLowerCase()))
        break
      case 'documentroot':
        current.documentRoot = unquote(value).replace(/\/+$/, '') || '/'
        break
      case 'sethandler':
      case 'proxypassmatch':
        if (/fcgi:/i.test(value)) current.fpmTarget = fcgiTarget(value)
        else if (/application\/x-httpd-php\b/i.test(value)) current.modPhp = true
        break
    }
  }
  return blocks
}

/** ¿El `listen` de un pool atiende ese destino? (socket igual, o mismo puerto en local). */
function listens(listen: string, target: string): boolean {
  if (!listen) return false
  if (listen.startsWith('/') || target.startsWith('/')) return listen === target
  const [lh, lp] = listen.includes(':') ? [listen.slice(0, listen.lastIndexOf(':')), listen.slice(listen.lastIndexOf(':') + 1)] : ['', listen]
  const [th, tp] = target.includes(':') ? [target.slice(0, target.lastIndexOf(':')), target.slice(target.lastIndexOf(':') + 1)] : ['', target]
  const local = (h: string) => (h === 'localhost' || h === '' || h === '[::1]' ? '127.0.0.1' : h)
  return lp === tp && (lh === '' || lh === '0.0.0.0' || local(lh) === local(th))
}

const PHP_APPS: readonly PhpAppKind[] = ['laravel', 'composer', 'wordpress', 'php']

/**
 * Cruza la salida del script de webs (vhosts, aplicaciones de cada DocumentRoot y cron) con los pools de PHP-FPM:
 * qué PHP usa cada web y qué no cuadra (composer.json, cron, FPM parado…).
 */
export function buildPhpSites(output: string, fpm: PhpPools): PhpSites {
  const all = rows(output)
  const defaultCli = branchOf(all.find((r) => r[0] === 'default')?.[1] ?? '')
  const fullVersions = new Map(all.filter((r) => r[0] === 'full' && r[1] && r[2]).map((r) => [r[1]!, r[2]!]))
  const modPhp = all.filter((r) => r[0] === 'modphp' && r[1]).map((r) => r[1]!)
  const globalRow = all.find((r) => r[0] === 'globalfpm' && r[1])
  const globalFpm = globalRow ? { version: globalRow[1]!, target: globalRow[2] || `/run/php/php${globalRow[1]}-fpm.sock` } : null
  const cronUnavailable = all.some((r) => r[0] === 'crondenied')

  const apps = new Map<string, PhpApp>()
  for (const [kind, docroot = '', root = '', type = '', ...f] of all) {
    if (kind !== 'app') continue
    const key = docroot.replace(/\/+$/, '') || '/'
    if (type === 'composer') {
      const [requirePhp = '', platformPhp = '', laravel = ''] = f
      apps.set(key, {
        kind: laravel ? 'laravel' : 'composer',
        root,
        framework: laravel ? `Laravel ${laravel.replace(/^v/, '')}` : null,
        requirePhp: requirePhp || null,
        platformPhp: platformPhp || null
      })
    } else if (type === 'wordpress') {
      apps.set(key, { kind: 'wordpress', root, framework: f[0] ? `WordPress ${f[0]}` : 'WordPress', requirePhp: null, platformPhp: null })
    } else if (type === 'php' || type === 'static' || type === 'missing') {
      apps.set(key, { kind: type, root, framework: null, requirePhp: null, platformPhp: null })
    }
  }

  const crons: { source: string; line: string }[] = all.filter((r) => r[0] === 'cron').map((r) => ({ source: r[1] ?? '', line: r.slice(2).join('\t') }))
  const runningVersions = new Set(fpm.masters.map((m) => m.version))

  // Una web por ServerName: el vhost de 443 manda; el de 80 suele ser solo la redirección.
  const groups = new Map<string, VhostBlock[]>()
  parseVhosts(all.filter((r) => r[0] === 'vh')).forEach((block, i) => {
    const key = block.serverName ?? `${block.file}#${i}`
    groups.set(key, [...(groups.get(key) ?? []), block])
  })

  const sites: PhpSite[] = [...groups.entries()].map(([key, blocks]) => {
    const main = blocks.find((b) => b.ports.includes('443') && b.documentRoot) ?? blocks.find((b) => b.documentRoot) ?? blocks[0]!
    const fpmBlock = blocks.find((b) => b.fpmTarget) ?? null
    const target = main.fpmTarget ?? fpmBlock?.fpmTarget ?? null

    let handler: PhpHandler
    if (target) {
      const pool = fpm.pools.find((p) => listens(p.listen, target)) ?? null
      handler = { kind: 'fpm', version: pool?.version ?? branchOf(target), pool: pool?.name ?? null, target }
    } else if (globalFpm && !main.modPhp) {
      const pool = fpm.pools.find((p) => listens(p.listen, globalFpm.target)) ?? null
      handler = { kind: 'fpm', version: globalFpm.version, pool: pool?.name ?? null, target: globalFpm.target }
    } else if (modPhp[0]) handler = { kind: 'mod_php', version: modPhp[0] }
    else handler = { kind: 'none' }

    const version = handler.kind === 'none' ? null : handler.version
    const fullVersion = version ? (fullVersions.get(version) ?? null) : null
    const app = main.documentRoot ? (apps.get(main.documentRoot) ?? null) : null
    const usesPhp = app !== null && PHP_APPS.includes(app.kind)

    const siteCrons: PhpCron[] = []
    if (app && usesPhp) {
      for (const cron of crons) {
        if (!cron.line.includes(`${app.root}/`) && !cron.line.includes(`${app.root} `)) continue
        const bin = /(?:^|\s)((?:\/\S*\/)?php(\d+\.\d+)?)(?=\s)/.exec(cron.line)
        if (!bin) continue
        const binary = bin[1]!
        siteCrons.push({ source: cron.source, line: cron.line, binary, version: bin[2] ?? (binary.startsWith('/usr/local/') ? null : defaultCli) })
      }
    }

    const warnings: string[] = []
    if (usesPhp) {
      const shown = fullVersion ?? version
      if (handler.kind === 'none') warnings.push('Apache no tiene cómo ejecutar PHP para esta web (ni mod_php ni PHP-FPM).')
      if (handler.kind === 'fpm' && !handler.pool) warnings.push(`El destino de PHP-FPM ${handler.target} no es de ningún pool.`)
      if (handler.kind === 'fpm' && handler.version && !runningVersions.has(handler.version)) {
        warnings.push(`PHP-FPM ${handler.version} no está en marcha.`)
      }
      if (app.requirePhp && shown && satisfiesPhp(shown, app.requirePhp) === false) {
        warnings.push(`composer.json pide PHP ${app.requirePhp} y la web usa ${shown}.`)
      }
      if (app.platformPhp && version && !app.platformPhp.startsWith(`${version}.`) && app.platformPhp !== version) {
        warnings.push(`composer.json fija config.platform.php = ${app.platformPhp} y la web usa ${version}: composer resuelve las dependencias para la versión fijada.`)
      }
      for (const cron of siteCrons) {
        if (!cron.version) continue
        if (version && cron.version !== version) warnings.push(`El cron usa PHP ${cron.version} (${cron.binary}) y la web ${version}.`)
        const cronFull = fullVersions.get(cron.version) ?? cron.version
        if (app.requirePhp && satisfiesPhp(cronFull, app.requirePhp) === false) {
          warnings.push(`El cron usa PHP ${cronFull} y composer.json pide ${app.requirePhp}.`)
        }
      }
    }

    return {
      name: main.serverName ?? key.replace(/#\d+$/, '').replace(/^.*\//, ''),
      aliases: [...new Set(blocks.flatMap((b) => b.aliases))].filter((a) => a !== main.serverName).sort(),
      ports: [...new Set(blocks.flatMap((b) => b.ports))].sort(),
      files: [...new Set(blocks.map((b) => b.file))],
      documentRoot: main.documentRoot,
      handler,
      app,
      crons: siteCrons,
      version,
      fullVersion,
      warnings: [...new Set(warnings)]
    }
  })
  sites.sort((a, b) => a.name.localeCompare(b.name))
  return { sites, defaultCli, modPhp, globalFpm, cronUnavailable }
}

/** Rama de PHP («8.2»): lo único que se acepta para recargar una versión de PHP-FPM. */
export const isPhpBranch = (value: string): boolean => /^\d{1,2}\.\d{1,2}$/.test(value)
