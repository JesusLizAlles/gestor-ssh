import { z } from 'zod'
import type { CommandReport, ModuleCalls } from '@shared/modules'
import { buildPhpSites, isPhpBranch, parsePhpOverview, parsePhpPools, PHP_INI_KEYS } from '@shared/php'
import { shellQuote as q } from '@shared/shell'
import { outputText, runScript, type RunResult } from './ssh/commands'
import type { ServerSession } from './ssh/sessions'

type PhpCall = Extract<keyof ModuleCalls, `php.${string}`>

const text = (r: RunResult) => r.stdout.toString('utf8')

export const phpSchemas: { [K in PhpCall]: z.ZodType<ModuleCalls[K]['args']> } = {
  'php.overview': z.object({}).strict(),
  'php.pools': z.object({ sudo: z.boolean() }),
  'php.sites': z.object({ sudo: z.boolean() }),
  'php.reload': z.object({ version: z.string().refine(isPhpBranch, 'versión de PHP no válida (p. ej. 8.2)') })
}

/**
 * Ajustes y extensiones de una SAPI. Se ejecuta con el CLI de esa versión cargando el php.ini y el conf.d de la SAPI
 * (PHP_INI_SCAN_DIR), así que las extensiones son las que esa SAPI carga de verdad. El CLI fuerza algunos ajustes
 * aunque el php.ini diga otra cosa (max_execution_time=0), así que para fpm y apache2 los valores salen de leer esos
 * mismos ficheros en el orden en que los carga PHP; lo que no aparece en ellos es el valor por defecto.
 */
const SETTINGS_CODE =
  `$cli = getenv("GSSH_SAPI") === "cli"; $cfg = []; ` +
  `if (!$cli) { $files = array_merge([php_ini_loaded_file()], array_map("trim", explode(",", (string) php_ini_scanned_files()))); ` +
  `foreach ($files as $f) { if ($f && is_readable($f)) { $p = @parse_ini_file($f, false, INI_SCANNER_RAW); if (is_array($p)) $cfg = array_merge($cfg, $p); } } } ` +
  `foreach (${JSON.stringify(PHP_INI_KEYS)} as $k) { $v = $cli ? ini_get($k) : ($cfg[$k] ?? ini_get($k)); ` +
  `echo "ini", chr(9), $k, chr(9), $v, PHP_EOL; } ` +
  `echo "ext", chr(9), strtolower(implode(",", get_loaded_extensions())), PHP_EOL;`

/** De composer.json y composer.lock: require.php, config.platform.php y la versión de laravel/framework. */
const COMPOSER_CODE =
  `$r = $argv[1]; $c = json_decode((string) @file_get_contents("$r/composer.json"), true) ?: []; ` +
  `$l = json_decode((string) @file_get_contents("$r/composer.lock"), true) ?: []; $fw = ""; ` +
  `foreach (($l["packages"] ?? []) as $p) { if (($p["name"] ?? "") === "laravel/framework") $fw = $p["version"]; } ` +
  `echo $c["require"]["php"] ?? "", chr(9), $c["config"]["platform"]["php"] ?? "", chr(9), $fw;`

/** El `php` por defecto: la versión que usan los cron que llaman a `php` a secas. */
const DEFAULT_PHP = `for p in /usr/bin/php /usr/local/bin/php; do [ -e "$p" ] && { printf 'default\\t%s\\n' "$(readlink -f "$p")"; break; }; done`

/** Versiones (Debian/Ubuntu: /etc/php/X.Y; si no, el único `php`), con FPM, mod_php y ajustes de cada SAPI. */
export const PHP_OVERVIEW = `
T=$(printf '\\t')
CODE=${q(SETTINGS_CODE)}
${DEFAULT_PHP}
found=0
for d in /etc/php/*/; do
  v=$(basename "$d")
  case "$v" in [0-9]*.[0-9]*) ;; *) continue ;; esac
  found=1
  printf 'version\\t%s\\n' "$v"
  [ -x "/usr/bin/php$v" ] && printf 'cli\\t%s\\t%s\\n' "$v" "$("/usr/bin/php$v" -r 'echo PHP_VERSION;' 2>/dev/null)"
  [ -x "/usr/sbin/php-fpm$v" ] && printf 'fpm\\t%s\\t%s\\t%s\\tphp%s-fpm\\n' "$v" "$(systemctl is-active "php$v-fpm" 2>/dev/null)" "$(systemctl is-enabled "php$v-fpm" 2>/dev/null)" "$v"
  if [ -e "/etc/apache2/mods-available/php$v.load" ]; then
    if [ -e "/etc/apache2/mods-enabled/php$v.load" ]; then printf 'apache\\t%s\\t1\\n' "$v"; else printf 'apache\\t%s\\t0\\n' "$v"; fi
  fi
  for s in cli fpm apache2; do
    [ -f "/etc/php/$v/$s/php.ini" ] || continue
    printf 'sapi\\t%s\\t%s\\n' "$v" "$s"
    [ -x "/usr/bin/php$v" ] || continue
    GSSH_SAPI=$s PHP_INI_SCAN_DIR="/etc/php/$v/$s/conf.d" "/usr/bin/php$v" -c "/etc/php/$v/$s/php.ini" -r "$CODE" 2>/dev/null | sed "s|^|val$T$v$T$s$T|"
  done
done
if [ $found = 0 ] && command -v php >/dev/null 2>&1; then
  v=$(php -r 'echo PHP_MAJOR_VERSION, ".", PHP_MINOR_VERSION;' 2>/dev/null)
  printf 'generic\\nversion\\t%s\\ncli\\t%s\\t%s\\nsapi\\t%s\\tcli\\n' "$v" "$v" "$(php -r 'echo PHP_VERSION;' 2>/dev/null)" "$v"
  GSSH_SAPI=cli php -r "$CODE" 2>/dev/null | sed "s|^|val$T$v\${T}cli$T|"
  for u in php-fpm "php$v-fpm"; do
    if systemctl cat "$u" >/dev/null 2>&1; then
      printf 'fpm\\t%s\\t%s\\t%s\\t%s\\n' "$v" "$(systemctl is-active "$u" 2>/dev/null)" "$(systemctl is-enabled "$u" 2>/dev/null)" "$u"
      break
    fi
  done
fi
true
`

/** Pools (configuración sin comentarios), procesos de PHP-FPM con su memoria y avisos recientes de los registros. */
export const PHP_POOLS = `
T=$(printf '\\t')
printf 'now\\t%s\\n' "$(date '+%d-%b-%Y %H:%M:%S')"
for f in /etc/php/*/fpm/pool.d/*.conf /etc/php-fpm.d/*.conf; do
  [ -f "$f" ] || continue
  grep -Ev '^[[:space:]]*([;#]|$)' "$f" 2>/dev/null | sed "s|^|cfg$T$f$T|"
done
ps -eo pid=,ppid=,rss=,etimes=,args= 2>/dev/null | while read -r pid ppid rss et args; do
  case "$args" in php-fpm*": "*) ;; *) continue ;; esac
  pss=$(awk '/^Pss:/ {print $2}' "/proc/$pid/smaps_rollup" 2>/dev/null)
  printf 'proc\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$pid" "$ppid" "$rss" "$pss" "$et" "$args"
done
for l in /var/log/php*-fpm.log /var/log/php-fpm/error.log; do
  [ -f "$l" ] || continue
  if [ ! -r "$l" ]; then printf 'logdenied\\t%s\\n' "$l"; continue; fi
  printf 'log\\t%s\\n' "$l"
  tail -n 5000 "$l" 2>/dev/null | grep -E 'WARNING|ERROR' | tail -n 300 | sed "s|^|logline$T$l$T|"
done
true
`

/** Vhosts de Apache, lo que hay en cada DocumentRoot y los cron que llaman a PHP. */
export const PHP_SITES = `
T=$(printf '\\t')
CODE=${q(COMPOSER_CODE)}
PHPBIN=$(command -v php 2>/dev/null || ls /usr/bin/php[0-9]*.[0-9]* 2>/dev/null | tail -n 1)
${DEFAULT_PHP}
for b in /usr/bin/php[0-9]*.[0-9]*; do
  [ -x "$b" ] && printf 'full\\t%s\\t%s\\n' "$(basename "$b" | sed 's/^php//')" "$("$b" -r 'echo PHP_VERSION;' 2>/dev/null)"
done
for m in /etc/apache2/mods-enabled/php*.load; do [ -e "$m" ] && printf 'modphp\\t%s\\n' "$(basename "$m" .load | sed 's/^php//')"; done
for c in /etc/apache2/conf-enabled/php*-fpm.conf; do
  [ -e "$c" ] && printf 'globalfpm\\t%s\\t%s\\n' "$(basename "$c" -fpm.conf | sed 's/^php//')" "$(grep -oE 'unix:/[^|" ]+' "$c" | head -n 1 | sed 's/^unix://')"
done
for f in /etc/apache2/sites-enabled/* /etc/httpd/conf.d/*.conf; do
  [ -f "$f" ] || continue
  grep -iE '^[[:space:]]*(</?VirtualHost|ServerName|ServerAlias|DocumentRoot|SetHandler|ProxyPassMatch)' "$f" 2>/dev/null | sed "s|^|vh$T$f$T|"
done
grep -hiE '^[[:space:]]*DocumentRoot[[:space:]]' /etc/apache2/sites-enabled/* /etc/httpd/conf.d/*.conf 2>/dev/null | awk '{print $2}' | tr -d '"' | sort -u |
while read -r d; do
  r=$(printf '%s' "$d" | sed 's|/*$||')
  case "$r" in */public) r=$(dirname "$r") ;; esac
  if [ ! -d "$d" ]; then printf 'app\\t%s\\t%s\\tmissing\\n' "$d" "$r"
  elif [ -f "$r/composer.json" ]; then
    printf 'app\\t%s\\t%s\\tcomposer\\t%s\\n' "$d" "$r" "$([ -n "$PHPBIN" ] && "$PHPBIN" -r "$CODE" "$r" 2>/dev/null)"
  elif [ -f "$d/wp-includes/version.php" ]; then
    printf 'app\\t%s\\t%s\\twordpress\\t%s\\n' "$d" "$d" "$(grep -m 1 'wp_version =' "$d/wp-includes/version.php" | cut -d "'" -f 2)"
  elif find "$d" -maxdepth 2 -name '*.php' -print 2>/dev/null | head -n 1 | grep -q .; then printf 'app\\t%s\\t%s\\tphp\\n' "$d" "$d"
  else printf 'app\\t%s\\t%s\\tstatic\\n' "$d" "$d"; fi
done
if [ -d /var/spool/cron/crontabs ] && [ ! -r /var/spool/cron/crontabs ]; then printf 'crondenied\\n'; fi
for f in /var/spool/cron/crontabs/* /var/spool/cron/*; do
  [ -f "$f" ] || continue
  grep -E 'php|artisan' "$f" 2>/dev/null | grep -Ev '^[[:space:]]*#' | sed "s|^|cron$T$(basename "$f")$T|"
done
for f in /etc/crontab /etc/cron.d/*; do
  [ -f "$f" ] || continue
  grep -E 'php|artisan' "$f" 2>/dev/null | grep -Ev '^[[:space:]]*#' | sed "s|^|cron$T$f$T|"
done
true
`

/** Prueba la configuración de una versión de PHP-FPM; el código de salida es el de `php-fpm -t`. */
const fpmTest = (version: string) => `
if [ -x /usr/sbin/php-fpm${version} ]; then bin=/usr/sbin/php-fpm${version}; else bin=$(command -v php-fpm); fi
[ -n "$bin" ] || { echo "PHP-FPM ${version} no está instalado"; exit 3; }
"$bin" -t 2>&1
`

/** Servicio de systemd de esa versión: phpX.Y-fpm (Debian/Ubuntu) o php-fpm. */
const fpmService = (version: string) =>
  `if systemctl cat php${version}-fpm >/dev/null 2>&1; then echo php${version}-fpm; elif systemctl cat php-fpm >/dev/null 2>&1; then echo php-fpm; fi`

export const phpHandlers: { [K in PhpCall]: (session: ServerSession, args: ModuleCalls[K]['args']) => Promise<ModuleCalls[K]['result']> } = {
  'php.overview': async (session) => parsePhpOverview(text(await runScript(session, PHP_OVERVIEW, { timeoutMs: 60_000 }))),
  'php.pools': async (session, { sudo }) => parsePhpPools(text(await runScript(session, PHP_POOLS, { sudo, timeoutMs: 60_000 }))),
  'php.sites': async (session, { sudo }) => {
    const [sites, pools] = await Promise.all([
      runScript(session, PHP_SITES, { sudo, timeoutMs: 90_000 }),
      runScript(session, PHP_POOLS, { sudo, timeoutMs: 60_000 })
    ])
    return buildPhpSites(text(sites), parsePhpPools(text(pools)))
  },
  'php.reload': async (session, { version }): Promise<CommandReport> => {
    const test = await runScript(session, fpmTest(version), { sudo: true })
    const report = outputText(test).trim()
    if (test.code !== 0) return { ok: false, text: `La configuración tiene errores; no se recarga.\n${report}` }
    const service = text(await runScript(session, fpmService(version))).trim()
    if (!service) return { ok: false, text: `${report}\nNo se encontró el servicio de PHP-FPM ${version}.` }
    const reload = await runScript(session, `systemctl reload ${q(service)}`, { sudo: true, timeoutMs: 60_000 })
    if (reload.code !== 0) return { ok: false, text: `${report}\nNo se pudo recargar ${service}:\n${outputText(reload)}` }
    return { ok: true, text: `${report}\n${service} recargado: los procesos terminan lo que están atendiendo y los nuevos usan la configuración nueva.` }
  }
}
