import { describe, expect, it } from 'vitest'
import { buildPhpSites, compareVersions, fcgiTarget, isPhpBranch, parseFpmDate, parsePhpOverview, parsePhpPools, satisfiesPhp } from '@shared/php'

/** Filas separadas por tabuladores, como las escriben los scripts. */
const tsv = (lines: string[][]) => lines.map((l) => l.join('\t')).join('\n') + '\n'

const OVERVIEW = tsv([
  ['default', '/usr/bin/php8.2'],
  ['version', '8.2'],
  ['cli', '8.2', '8.2.36'],
  ['fpm', '8.2', 'active', 'enabled', 'php8.2-fpm'],
  ['apache', '8.2', '1'],
  ['sapi', '8.2', 'cli'],
  ['val', '8.2', 'cli', 'ini', 'memory_limit', '-1'],
  ['val', '8.2', 'cli', 'ext', 'core,date,pdo_mysql,zend opcache,intl'],
  ['sapi', '8.2', 'apache2'],
  ['val', '8.2', 'apache2', 'ini', 'memory_limit', '128M'],
  ['val', '8.2', 'apache2', 'ini', 'display_errors', 'Off'],
  ['val', '8.2', 'apache2', 'ini', 'date.timezone', ''],
  ['val', '8.2', 'apache2', 'ext', 'core,date,pdo_mysql,zend opcache'],
  ['version', '8.10'],
  ['version', '8.5'],
  ['cli', '8.5', '8.5.13'],
  ['fpm', '8.5', 'inactive', 'disabled', 'php8.5-fpm'],
  ['apache', '8.5', '0'],
  ['sapi', '8.5', 'fpm']
])

describe('PHP: versiones', () => {
  it('versiones con CLI, FPM, mod_php y ajustes de cada SAPI', () => {
    const o = parsePhpOverview(OVERVIEW)
    expect(o).toMatchObject({ installed: true, defaultCli: '8.2', layout: 'debian' })
    expect(o.versions.map((v) => v.version)).toEqual(['8.2', '8.5', '8.10'])
    const v82 = o.versions[0]!
    expect(v82).toMatchObject({ full: '8.2.36', cli: true, fpm: { service: 'php8.2-fpm', active: 'active', enabled: 'enabled' }, apache: { enabled: true } })
    expect(v82.sapis.map((s) => s.sapi)).toEqual(['cli', 'apache2'])
    expect(v82.sapis[0]!.extensions).toEqual(['core', 'date', 'intl', 'pdo_mysql', 'zend opcache'])
    expect(v82.sapis[1]!.ini).toEqual({ memory_limit: '128M', display_errors: 'Off', 'date.timezone': '' })
    // Sin CLI de esa versión no se pueden leer ni ajustes ni extensiones.
    expect(o.versions[1]!.sapis[0]).toEqual({ sapi: 'fpm', ini: null, extensions: null })
    expect(o.versions[2]).toMatchObject({ cli: false, fpm: null, apache: null })
  })

  it('un servidor con un solo PHP (sin /etc/php/X.Y)', () => {
    const o = parsePhpOverview(tsv([['generic'], ['version', '8.3'], ['cli', '8.3', '8.3.6'], ['fpm', '8.3', 'active', 'enabled', 'php-fpm'], ['sapi', '8.3', 'cli']]))
    expect(o).toMatchObject({ installed: true, layout: 'other', defaultCli: '8.3' })
    expect(o.versions[0]!.fpm).toEqual({ service: 'php-fpm', active: 'active', enabled: 'enabled' })
  })

  it('sin PHP', () => {
    expect(parsePhpOverview('')).toEqual({ installed: false, defaultCli: null, layout: 'debian', versions: [] })
  })
})

const POOLS = tsv([
  ['now', '14-Dec-2026 12:00:00'],
  ['cfg', '/etc/php/8.2/fpm/pool.d/api.conf', '[api]'],
  ['cfg', '/etc/php/8.2/fpm/pool.d/api.conf', 'user = www-data'],
  ['cfg', '/etc/php/8.2/fpm/pool.d/api.conf', 'group = www-data'],
  ['cfg', '/etc/php/8.2/fpm/pool.d/api.conf', 'listen = /run/php/php8.2-fpm-$pool.sock'],
  ['cfg', '/etc/php/8.2/fpm/pool.d/api.conf', 'pm = dynamic'],
  ['cfg', '/etc/php/8.2/fpm/pool.d/api.conf', 'pm.max_children = 12'],
  ['cfg', '/etc/php/8.2/fpm/pool.d/api.conf', 'pm.start_servers = 3'],
  ['cfg', '/etc/php/8.2/fpm/pool.d/api.conf', 'php_admin_value[memory_limit] = 256M'],
  ['cfg', '/etc/php/8.2/fpm/pool.d/api.conf', 'php_admin_flag[display_errors] = off'],
  ['cfg', '/etc/php/8.5/fpm/pool.d/www.conf', '[www]'],
  ['cfg', '/etc/php/8.5/fpm/pool.d/www.conf', 'listen = "127.0.0.1:9085"'],
  ['cfg', '/etc/php/8.5/fpm/pool.d/www.conf', 'pm = ondemand'],
  ['cfg', '/etc/php/8.5/fpm/pool.d/www.conf', 'pm.max_children = 8'],
  ['cfg', '/etc/php/8.5/fpm/pool.d/www.conf', 'pm.process_idle_timeout = 10s'],
  ['proc', '100', '1', '20000', '9000', '7200', 'php-fpm: master process (/etc/php/8.2/fpm/php-fpm.conf)'],
  ['proc', '101', '100', '80000', '30000', '7000', 'php-fpm: pool api'],
  ['proc', '102', '100', '60000', '20000', '6000', 'php-fpm: pool api'],
  ['proc', '200', '1', '18000', '', '100', 'php-fpm: master process (/etc/php/8.5/fpm/php-fpm.conf)'],
  ['proc', '201', '200', '50000', '', '90', 'php-fpm: pool www'],
  // Un pool «www» de otra versión no se mezcla con el de 8.5.
  ['proc', '301', '999', '10000', '5000', '50', 'php-fpm: pool www'],
  ['log', '/var/log/php8.2-fpm.log'],
  ['logline', '/var/log/php8.2-fpm.log', '[13-Dec-2026 09:00:00] WARNING: [pool api] server reached pm.max_children setting (12), consider raising it'],
  ['logline', '/var/log/php8.2-fpm.log', '[14-Dec-2026 09:55:10] WARNING: [pool api] server reached pm.max_children setting (12), consider raising it'],
  ['logline', '/var/log/php8.2-fpm.log', '[14-Dec-2026 09:55:40] WARNING: [pool api] server reached pm.max_children setting (12), consider raising it'],
  ['logline', '/var/log/php8.2-fpm.log', '[14-Dec-2026 10:00:00] WARNING: [pool api] child 12 exited on signal 9 (SIGKILL) after 30.1 seconds from start'],
  ['logdenied', '/var/log/php8.5-fpm.log']
])

describe('PHP: pools de PHP-FPM', () => {
  it('configuración, procesos con su memoria y avisos de las últimas 24 h', () => {
    const p = parsePhpPools(POOLS)
    expect(p.pools.map((x) => `${x.version}/${x.name}`)).toEqual(['8.2/api', '8.5/www'])
    const api = p.pools[0]!
    expect(api).toMatchObject({
      file: '/etc/php/8.2/fpm/pool.d/api.conf',
      listen: '/run/php/php8.2-fpm-api.sock',
      user: 'www-data',
      pm: 'dynamic',
      maxChildren: 12,
      startServers: 3,
      minSpareServers: null,
      phpSettings: { memory_limit: '256M', display_errors: 'off' },
      processes: 2,
      rss: { total: 140000, average: 70000, max: 80000 },
      pss: { total: 50000, average: 25000, max: 30000 },
      maxChildrenReached24h: 2,
      lastMaxChildrenAt: '14-Dec-2026 09:55:40',
      warnings24h: 1
    })
    const www = p.pools[1]!
    expect(www).toMatchObject({ listen: '127.0.0.1:9085', pm: 'ondemand', idleTimeout: '10s', processes: 1, pss: null, maxChildrenReached24h: 0 })
    expect(p.pssUnavailable).toBe(true)
    expect(p.masters.map((m) => [m.version, m.pid, m.uptimeSeconds])).toEqual([
      ['8.2', 100, 7200],
      ['8.5', 200, 100]
    ])
    expect(p.logs).toEqual([
      expect.objectContaining({ version: '8.2', denied: false }),
      { version: '8.5', path: '/var/log/php8.5-fpm.log', denied: true, lines: [] }
    ])
  })

  it('fecha de los registros de PHP-FPM', () => {
    expect(parseFpmDate('14-Dec-2026 09:55:40')).toBe(Date.UTC(2026, 11, 14, 9, 55, 40))
    expect(parseFpmDate('[14-Dec-2026')).toBeNull()
  })
})

describe('PHP: restricciones de composer', () => {
  it.each([
    ['8.2.36', '^8.2', true],
    ['8.2.36', '^8.3', false],
    ['8.5.13', '^8.3', true],
    ['9.0.0', '^8.3', false],
    ['8.2.36', '^7.3|^8.0', true],
    ['8.2.36', '^7.3 || ^8.0', true],
    ['7.2.0', '^7.3|^8.0', false],
    ['8.2.36', '>=8.1 <8.4', true],
    ['8.4.1', '>=8.1,<8.4', false],
    ['8.2.36', '~8.2.0', true],
    ['8.3.0', '~8.2.0', false],
    ['8.3.0', '~8.2', true],
    ['8.2.36', '8.2.*', true],
    ['8.3.1', '8.2.*', false],
    ['8.2.36', '8.1 - 8.3', true],
    ['8.2', '^8.2', true],
    ['8.2.36', '*', true],
    ['8.2.36', 'dev-main', null],
    ['x', '^8.2', null]
  ])('%s cumple %s → %s', (version, constraint, expected) => {
    expect(satisfiesPhp(version, constraint)).toBe(expected)
  })

  it('compara versiones como números', () => {
    expect(['8.10', '8.2', '7.4'].sort(compareVersions)).toEqual(['7.4', '8.2', '8.10'])
    expect(isPhpBranch('8.2')).toBe(true)
    expect(isPhpBranch('8.2; rm -rf /')).toBe(false)
  })

  it('destino FastCGI de SetHandler y ProxyPassMatch', () => {
    expect(fcgiTarget('"proxy:unix:/run/php/php8.5-fpm-crm.sock|fcgi://localhost"')).toBe('/run/php/php8.5-fpm-crm.sock')
    expect(fcgiTarget('^/(.*\\.php)$ fcgi://127.0.0.1:9085/var/www/app/$1')).toBe('127.0.0.1:9085')
    expect(fcgiTarget('application/x-httpd-php')).toBeNull()
  })
})

const SITES = tsv([
  ['default', '/usr/bin/php8.2'],
  ['full', '8.2', '8.2.36'],
  ['full', '8.5', '8.5.13'],
  ['modphp', '8.2'],
  // Laravel 10 con mod_php y su cron.
  ['vh', '/etc/apache2/sites-enabled/api.conf', '<VirtualHost *:80>'],
  ['vh', '/etc/apache2/sites-enabled/api.conf', '    ServerName api.example.com'],
  ['vh', '/etc/apache2/sites-enabled/api.conf', '    DocumentRoot /var/www/api/public'],
  ['vh', '/etc/apache2/sites-enabled/api.conf', '</VirtualHost>'],
  ['vh', '/etc/apache2/sites-enabled/api-le-ssl.conf', '<VirtualHost *:443>'],
  ['vh', '/etc/apache2/sites-enabled/api-le-ssl.conf', '    ServerName api.example.com'],
  ['vh', '/etc/apache2/sites-enabled/api-le-ssl.conf', '    ServerAlias www.api.example.com api.example.com'],
  ['vh', '/etc/apache2/sites-enabled/api-le-ssl.conf', '    DocumentRoot "/var/www/api/public/"'],
  ['vh', '/etc/apache2/sites-enabled/api-le-ssl.conf', '</VirtualHost>'],
  // Laravel 13 en su pool de FPM 8.5, con un cron que todavía llama a `php` (8.2).
  ['vh', '/etc/apache2/sites-enabled/crm-le-ssl.conf', '<VirtualHost *:443>'],
  ['vh', '/etc/apache2/sites-enabled/crm-le-ssl.conf', '    ServerName crm.example.com'],
  ['vh', '/etc/apache2/sites-enabled/crm-le-ssl.conf', '    DocumentRoot /var/www/crm/public'],
  ['vh', '/etc/apache2/sites-enabled/crm-le-ssl.conf', '        SetHandler "proxy:unix:/run/php/php8.5-fpm-crm.sock|fcgi://localhost"'],
  ['vh', '/etc/apache2/sites-enabled/crm-le-ssl.conf', '</VirtualHost>'],
  // Pide PHP 8.3 pero va con mod_php 8.2.
  ['vh', '/etc/apache2/sites-enabled/new.conf', '<VirtualHost *:443>'],
  ['vh', '/etc/apache2/sites-enabled/new.conf', 'ServerName new.example.com'],
  ['vh', '/etc/apache2/sites-enabled/new.conf', 'DocumentRoot /var/www/new/public'],
  ['vh', '/etc/apache2/sites-enabled/new.conf', 'SetHandler "proxy:unix:/run/php/php8.4-fpm-old.sock|fcgi://localhost"'],
  ['vh', '/etc/apache2/sites-enabled/new.conf', '</VirtualHost>'],
  // Dos webs en el mismo fichero: una estática y WordPress.
  ['vh', '/etc/apache2/sites-enabled/varias.conf', '<VirtualHost *:443>'],
  ['vh', '/etc/apache2/sites-enabled/varias.conf', 'ServerName carta.example.com'],
  ['vh', '/etc/apache2/sites-enabled/varias.conf', 'DocumentRoot /var/www/carta/dist'],
  ['vh', '/etc/apache2/sites-enabled/varias.conf', '</VirtualHost>'],
  ['vh', '/etc/apache2/sites-enabled/varias.conf', '<VirtualHost *:443>'],
  ['vh', '/etc/apache2/sites-enabled/varias.conf', 'ServerName blog.example.com'],
  ['vh', '/etc/apache2/sites-enabled/varias.conf', 'DocumentRoot /var/www/blog'],
  ['vh', '/etc/apache2/sites-enabled/varias.conf', '</VirtualHost>'],
  ['app', '/var/www/api/public', '/var/www/api', 'composer', '^8.1', '', 'v10.48.28'],
  ['app', '/var/www/crm/public', '/var/www/crm', 'composer', '^8.3', '8.2.0', 'v13.17.0'],
  ['app', '/var/www/new/public', '/var/www/new', 'composer', '^7.3|^8.0', '', ''],
  ['app', '/var/www/carta/dist', '/var/www/carta/dist', 'static'],
  ['app', '/var/www/blog', '/var/www/blog', 'wordpress', '6.7.1'],
  ['cron', 'www-data', '* * * * * php /var/www/api/artisan schedule:run >> /dev/null 2>&1'],
  ['cron', 'www-data', '* * * * * php /var/www/crm/artisan schedule:run >> /dev/null 2>&1'],
  ['cron', '/etc/cron.d/crm', '* * * * * www-data /usr/bin/php8.5 /var/www/crm/artisan queue:work --stop-when-empty'],
  ['cron', 'www-data', '* * * * * php /var/www/api-old/artisan schedule:run']
])

const FPM = parsePhpPools(
  tsv([
    ['cfg', '/etc/php/8.5/fpm/pool.d/crm.conf', '[crm]'],
    ['cfg', '/etc/php/8.5/fpm/pool.d/crm.conf', 'listen = /run/php/php8.5-fpm-crm.sock'],
    ['proc', '10', '1', '1', '1', '1', 'php-fpm: master process (/etc/php/8.5/fpm/php-fpm.conf)']
  ])
)

describe('PHP: webs', () => {
  it('qué PHP usa cada web, su aplicación, su cron y lo que no cuadra', () => {
    const r = buildPhpSites(SITES, FPM)
    expect(r).toMatchObject({ defaultCli: '8.2', modPhp: ['8.2'], globalFpm: null, cronUnavailable: false })
    expect(r.sites.map((s) => s.name)).toEqual(['api.example.com', 'blog.example.com', 'carta.example.com', 'crm.example.com', 'new.example.com'])
    const [api, blog, carta, crm, nuevo] = r.sites as [any, any, any, any, any]

    // El de 443 manda; el de 80 suma su puerto y su fichero.
    expect(api).toMatchObject({
      ports: ['443', '80'],
      aliases: ['www.api.example.com'],
      documentRoot: '/var/www/api/public',
      handler: { kind: 'mod_php', version: '8.2' },
      fullVersion: '8.2.36',
      app: { kind: 'laravel', framework: 'Laravel 10.48.28', requirePhp: '^8.1', root: '/var/www/api' },
      crons: [{ source: 'www-data', binary: 'php', version: '8.2' }],
      warnings: []
    })
    expect(api.files).toHaveLength(2)

    expect(crm.handler).toEqual({ kind: 'fpm', version: '8.5', pool: 'crm', target: '/run/php/php8.5-fpm-crm.sock' })
    expect(crm.crons.map((c: { binary: string; version: string }) => `${c.binary}=${c.version}`)).toEqual(['php=8.2', '/usr/bin/php8.5=8.5'])
    expect(crm.warnings).toEqual([
      'composer.json fija config.platform.php = 8.2.0 y la web usa 8.5: composer resuelve las dependencias para la versión fijada.',
      'El cron usa PHP 8.2 (php) y la web 8.5.',
      'El cron usa PHP 8.2.36 y composer.json pide ^8.3.'
    ])

    // Un socket que no es de ningún pool, de una versión de FPM que no está en marcha.
    expect(nuevo.handler).toEqual({ kind: 'fpm', version: '8.4', pool: null, target: '/run/php/php8.4-fpm-old.sock' })
    expect(nuevo.warnings).toEqual(['El destino de PHP-FPM /run/php/php8.4-fpm-old.sock no es de ningún pool.', 'PHP-FPM 8.4 no está en marcha.'])

    expect(blog).toMatchObject({ app: { kind: 'wordpress', framework: 'WordPress 6.7.1' }, warnings: [] })
    expect(carta).toMatchObject({ app: { kind: 'static' }, crons: [], warnings: [] })
  })

  it('composer.json que pide una versión que no es la de la web', () => {
    const out = tsv([
      ['full', '8.2', '8.2.36'],
      ['modphp', '8.2'],
      ['vh', '/etc/apache2/sites-enabled/a.conf', '<VirtualHost *:443>'],
      ['vh', '/etc/apache2/sites-enabled/a.conf', 'ServerName a.example.com'],
      ['vh', '/etc/apache2/sites-enabled/a.conf', 'DocumentRoot /var/www/a/public'],
      ['vh', '/etc/apache2/sites-enabled/a.conf', '</VirtualHost>'],
      ['app', '/var/www/a/public', '/var/www/a', 'composer', '^8.3', '', 'v13.0.0'],
      ['crondenied']
    ])
    const r = buildPhpSites(out, parsePhpPools(''))
    expect(r.cronUnavailable).toBe(true)
    expect(r.sites[0]!.warnings).toEqual(['composer.json pide PHP ^8.3 y la web usa 8.2.36.'])
  })

  it('con a2enconf phpX.Y-fpm, las webs sin manejador propio van a ese FPM', () => {
    const out = tsv([
      ['globalfpm', '8.3', '/run/php/php8.3-fpm.sock'],
      ['vh', '/etc/apache2/sites-enabled/a.conf', '<VirtualHost *:80>'],
      ['vh', '/etc/apache2/sites-enabled/a.conf', 'DocumentRoot /var/www/a'],
      ['vh', '/etc/apache2/sites-enabled/a.conf', '</VirtualHost>'],
      ['app', '/var/www/a', '/var/www/a', 'php']
    ])
    const fpm = parsePhpPools(
      tsv([
        ['cfg', '/etc/php/8.3/fpm/pool.d/www.conf', '[www]'],
        ['cfg', '/etc/php/8.3/fpm/pool.d/www.conf', 'listen = /run/php/php8.3-fpm.sock'],
        ['proc', '5', '1', '1', '1', '1', 'php-fpm: master process (/etc/php/8.3/fpm/php-fpm.conf)']
      ])
    )
    const [site] = buildPhpSites(out, fpm).sites
    // Sin ServerName, el nombre es el del fichero.
    expect(site).toMatchObject({ name: 'a.conf', handler: { kind: 'fpm', version: '8.3', pool: 'www' }, warnings: [] })
  })
})
