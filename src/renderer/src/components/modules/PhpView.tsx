import { useCallback, useState } from 'react'
import { formatSize } from '@shared/format'
import { PHP_INI_KEYS, type MemoryStats, type PhpHandler, type PhpOverview, type PhpSite, type PhpVersionInfo } from '@shared/php'
import type { ServerSummary } from '@shared/types'
import { useModuleCall } from '../../lib/sudo'
import { Icon } from '../Icon'
import { FileLog, SubTabs, useLoad, useStoredFlag } from './common'

interface Props {
  server: ServerSummary
  onOpenFile: (path: string) => void
}

type Tab = 'versions' | 'pools' | 'sites' | 'logs'
type Call = ReturnType<typeof useModuleCall>

const kb = (value: number) => formatSize(value * 1024)

export function PhpView({ server, onOpenFile }: Props) {
  const call = useModuleCall(server)
  const overview = useLoad(useCallback(() => call('php.overview', {}), [call]))
  const [tab, setTab] = useState<Tab>('versions')
  const [sudo, setSudo] = useStoredFlag(`php-sudo:${server.id}`, true)
  const [refreshKey, setRefreshKey] = useState(0)

  const data = overview.data
  if (overview.loading && !data) return <div className="welcome">Comprobando PHP…</div>
  if (overview.error) return <div className="notice error" style={{ margin: 12 }}>{overview.error}</div>
  if (!data?.installed) return <div className="welcome">PHP no está instalado en {server.name}.</div>

  const refresh = () => {
    overview.reload()
    setRefreshKey((k) => k + 1)
  }

  return (
    <div className="module-view">
      <div className="module-header">
        <strong>PHP</strong>
        <span className="note">
          {data.versions.map((v) => v.version).join(' · ')}
          {data.defaultCli && ` — «php» es la ${data.defaultCli}`}
        </span>
        <div className="spacer" />
        <label className="check note" title="Con sudo se ve la memoria real de los procesos (PSS), los registros de PHP-FPM y los crontab de los usuarios">
          <input type="checkbox" checked={sudo} onChange={(e) => setSudo(e.target.checked)} /> Usar sudo
        </label>
        <button className="icon" title="Actualizar" onClick={refresh}>
          <Icon name="refresh" />
        </button>
      </div>
      <SubTabs
        tabs={[
          ['versions', `Versiones (${data.versions.length})`],
          ['pools', 'Pools de PHP-FPM'],
          ['sites', 'Webs'],
          ['logs', 'Registro de PHP-FPM']
        ]}
        value={tab}
        onChange={setTab}
      />
      <div className="module-body">
        {tab === 'logs' ? (
          <LogsTab key={`${refreshKey}-${sudo}`} call={call} sudo={sudo} server={server} />
        ) : (
          // Varias tablas seguidas: que no se encojan (cada una tiene su propio desplazamiento); se desplaza el cuerpo.
          <div style={{ flex: 'none' }}>
            {tab === 'versions' && <VersionsTab key={refreshKey} data={data} call={call} />}
            {tab === 'pools' && <PoolsTab key={`${refreshKey}-${sudo}`} call={call} sudo={sudo} onOpenFile={onOpenFile} />}
            {tab === 'sites' && <SitesTab key={`${refreshKey}-${sudo}`} call={call} sudo={sudo} onOpenFile={onOpenFile} />}
          </div>
        )}
      </div>
    </div>
  )
}

// ── Versiones ──────────────────────────────────────────────────────────────

function FpmState({ fpm }: { fpm: PhpVersionInfo['fpm'] }) {
  if (!fpm) return <span className="note">—</span>
  const tone = fpm.active === 'active' ? 'ok' : fpm.active === 'failed' ? 'error' : ''
  return (
    <span title={fpm.service}>
      <span className={`state-pill ${tone}`}>{fpm.active === 'active' ? 'en marcha' : fpm.active}</span>{' '}
      <span className="note">{fpm.enabled === 'enabled' ? 'al arrancar' : fpm.enabled}</span>
    </span>
  )
}

function VersionsTab({ data, call }: { data: PhpOverview; call: Call }) {
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const [allExtensions, setAllExtensions] = useState(false)

  const reload = async (version: string) => {
    setBusy(version)
    setMessage(null)
    try {
      setMessage(await call('php.reload', { version }))
    } catch (err) {
      setMessage({ ok: false, text: (err as Error).message })
    } finally {
      setBusy(null)
    }
  }

  // Una columna por versión y SAPI con datos.
  const columns = data.versions.flatMap((v) => v.sapis.map((s) => ({ label: `${v.version} ${s.sapi}`, sapi: s })))
  const withExt = columns.filter((c) => c.sapi.extensions)
  const extensions = [...new Set(withExt.flatMap((c) => c.sapi.extensions!))].sort()
  const shownExtensions = allExtensions ? extensions : extensions.filter((e) => withExt.some((c) => !c.sapi.extensions!.includes(e)))

  return (
    <>
      {message && <div className={`notice ${message.ok ? 'ok' : 'error'}`} style={{ whiteSpace: 'pre-wrap' }}>{message.text}</div>}
      <div className="result-table-wrap">
        <table className="result-table">
          <thead>
            <tr>
              <th>Versión</th>
              <th>CLI</th>
              <th>PHP-FPM</th>
              <th>Apache (mod_php)</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.versions.map((v) => (
              <tr key={v.version}>
                <td>
                  <strong>{v.version}</strong> <span className="note">{v.full}</span>
                  {data.defaultCli === v.version && <span className="state-pill" style={{ marginLeft: 6 }}>php por defecto</span>}
                </td>
                <td>{v.cli ? 'sí' : <span className="note">—</span>}</td>
                <td>
                  <FpmState fpm={v.fpm} />
                </td>
                <td>{v.apache ? v.apache.enabled ? <span className="state-pill ok">activo</span> : <span className="note">instalado, inactivo</span> : <span className="note">—</span>}</td>
                <td className="row-action">
                  {v.fpm && (
                    <button disabled={busy !== null} onClick={() => void reload(v.version)} title={`php-fpm${v.version} -t y, si está bien, systemctl reload ${v.fpm.service}`}>
                      {busy === v.version ? '…' : 'Probar y recargar'}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {columns.length > 0 && (
        <>
          <div className="section-label" style={{ marginTop: 16 }}>
            Ajustes de php.ini por SAPI
          </div>
          <div className="result-table-wrap">
            <table className="result-table">
              <thead>
                <tr>
                  <th>Ajuste</th>
                  {columns.map((c) => (
                    <th key={c.label}>{c.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {PHP_INI_KEYS.map((key) => (
                  <tr key={key}>
                    <td className="mono">{key}</td>
                    {columns.map((c) => (
                      <td key={c.label} className={c.sapi.ini?.[key] ? 'mono' : 'note'}>
                        {c.sapi.ini === null ? '?' : c.sapi.ini[key] || '—'}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="note">
            «?»: no está el CLI de esa versión para leerlo. En cli, el valor efectivo (el CLI fuerza max_execution_time=0); en fpm y apache2, el de
            su php.ini y su conf.d.
          </p>

          <div className="section-label" style={{ marginTop: 16, display: 'flex', alignItems: 'center', gap: 12 }}>
            Extensiones {allExtensions ? `(${extensions.length})` : `que no están en todas (${shownExtensions.length})`}
            <label className="check note">
              <input type="checkbox" checked={allExtensions} onChange={(e) => setAllExtensions(e.target.checked)} /> Ver todas
            </label>
          </div>
          {shownExtensions.length === 0 ? (
            <div className="empty-note">Todas las SAPI tienen las mismas extensiones.</div>
          ) : (
            <div className="result-table-wrap">
              <table className="result-table">
                <thead>
                  <tr>
                    <th>Extensión</th>
                    {withExt.map((c) => (
                      <th key={c.label}>{c.label}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {shownExtensions.map((ext) => (
                    <tr key={ext}>
                      <td className="mono">{ext}</td>
                      {withExt.map((c) => (
                        <td key={c.label}>{c.sapi.extensions!.includes(ext) ? '✓' : <span style={{ color: 'var(--warn)' }}>falta</span>}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </>
  )
}

// ── Pools ──────────────────────────────────────────────────────────────────

function Memory({ stats, field }: { stats: MemoryStats | null; field: 'average' | 'max' }) {
  return stats ? <>{kb(stats[field])}</> : <span className="note">—</span>
}

function PoolsTab({ call, sudo, onOpenFile }: { call: Call; sudo: boolean; onOpenFile: (path: string) => void }) {
  const pools = useLoad(useCallback(() => call('php.pools', { sudo }), [call, sudo]))
  if (pools.loading && !pools.data) return <div className="empty-note loading">Leyendo los pools…</div>
  if (pools.error) return <div className="notice error">{pools.error}</div>
  const data = pools.data!
  if (!data.pools.length) {
    return (
      <div className="empty-note">
        No hay pools de PHP-FPM (/etc/php/X.Y/fpm/pool.d ni /etc/php-fpm.d). Con mod_php, Apache ejecuta PHP dentro de sus propios procesos.
      </div>
    )
  }
  const pssShown = !data.pssUnavailable
  return (
    <>
      {data.pssUnavailable && (
        <div className="notice warn">
          Sin sudo se muestra la RSS, que cuenta en cada proceso la memoria compartida (opcache, librerías): sale más alta que la real. Activa «Usar
          sudo» para ver la PSS.
        </div>
      )}
      <div className="result-table-wrap">
        <table className="result-table">
          <thead>
            <tr>
              <th>Versión</th>
              <th>Pool</th>
              <th>Escucha en</th>
              <th>Usuario</th>
              <th>pm</th>
              <th title="pm.max_children">Máx. procesos</th>
              <th>Procesos</th>
              <th>Memoria media ({pssShown ? 'PSS' : 'RSS'})</th>
              <th>Máxima</th>
              <th title="pm.max_children × memoria media: lo que ocupa el pool lleno">Lleno</th>
              <th title="Avisos «server reached pm.max_children» de las últimas 24 h">Llegó al máximo (24 h)</th>
            </tr>
          </thead>
          <tbody>
            {data.pools.map((p) => {
              const memory = pssShown ? p.pss : p.rss
              return (
                <tr key={`${p.version}/${p.name}`}>
                  <td>{p.version ?? '?'}</td>
                  <td>
                    <button className="link mono" onClick={() => onOpenFile(p.file)} title={`Abrir ${p.file} en el editor`}>
                      {p.name}
                    </button>
                  </td>
                  <td className="mono note">{p.listen}</td>
                  <td>{p.user}</td>
                  <td>{p.pm}</td>
                  <td>{p.maxChildren ?? '—'}</td>
                  <td>{p.processes}</td>
                  <td>
                    <Memory stats={memory} field="average" />
                  </td>
                  <td>
                    <Memory stats={memory} field="max" />
                  </td>
                  <td>{memory && p.maxChildren ? kb(memory.average * p.maxChildren) : <span className="note">—</span>}</td>
                  <td title={p.lastMaxChildrenAt ? `Último: ${p.lastMaxChildrenAt}` : undefined}>
                    {p.maxChildrenReached24h > 0 ? <span className="state-pill warn">{p.maxChildrenReached24h} veces</span> : <span className="note">no</span>}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      {data.pools.some((p) => Object.keys(p.phpSettings).length > 0) && (
        <>
          <div className="section-label" style={{ marginTop: 16 }}>
            Ajustes propios de cada pool (php_admin_value / php_value)
          </div>
          <ul className="file-links">
            {data.pools
              .filter((p) => Object.keys(p.phpSettings).length > 0)
              .map((p) => (
                <li key={`${p.version}/${p.name}`} className="mono note">
                  {p.version} {p.name}: {Object.entries(p.phpSettings).map(([k, v]) => `${k}=${v}`).join(' · ')}
                </li>
              ))}
          </ul>
        </>
      )}
      <p className="note">
        En marcha:{' '}
        {data.masters.length
          ? data.masters.map((m) => `PHP-FPM ${m.version ?? '?'} (pid ${m.pid}, ${formatUptime(m.uptimeSeconds)})`).join(' · ')
          : 'ningún maestro de PHP-FPM'}
      </p>
    </>
  )
}

function formatUptime(seconds: number): string {
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`
  if (seconds < 86400) return `${Math.round(seconds / 3600)} h`
  return `${Math.round(seconds / 86400)} días`
}

// ── Webs ───────────────────────────────────────────────────────────────────

function handlerLabel(handler: PhpHandler): string {
  if (handler.kind === 'mod_php') return `mod_php ${handler.version}`
  if (handler.kind === 'fpm') return `FPM ${handler.version ?? '?'}${handler.pool ? ` · ${handler.pool}` : ''}`
  return '—'
}

const APP_LABEL = { laravel: 'Laravel', composer: 'Composer', wordpress: 'WordPress', php: 'PHP', static: 'Estática', missing: 'No existe' } as const

function appLabel(site: PhpSite): string {
  if (!site.app) return '—'
  return site.app.framework ?? APP_LABEL[site.app.kind]
}

function SitesTab({ call, sudo, onOpenFile }: { call: Call; sudo: boolean; onOpenFile: (path: string) => void }) {
  const sites = useLoad(useCallback(() => call('php.sites', { sudo }), [call, sudo]))
  const [onlyPhp, setOnlyPhp] = useState(true)
  if (sites.loading && !sites.data) return <div className="empty-note loading">Leyendo los vhosts de Apache y sus aplicaciones…</div>
  if (sites.error) return <div className="notice error">{sites.error}</div>
  const data = sites.data!
  const withPhp = data.sites.filter((s) => s.app && s.app.kind !== 'static' && s.app.kind !== 'missing')
  const shown = onlyPhp ? withPhp : data.sites
  const warned = withPhp.filter((s) => s.warnings.length).length
  const fpm = withPhp.filter((s) => s.handler.kind === 'fpm').length

  return (
    <>
      <div className="stat-grid">
        <div className="stat-card">
          <div className="stat-value">{withPhp.length}</div>
          <div className="stat-label">webs con PHP (de {data.sites.length})</div>
        </div>
        <div className={`stat-card ${fpm ? 'ok' : ''}`}>
          <div className="stat-value">{fpm}</div>
          <div className="stat-label">con PHP-FPM</div>
        </div>
        <div className="stat-card">
          <div className="stat-value">{withPhp.length - fpm}</div>
          <div className="stat-label">con mod_php {data.modPhp.join(', ')}</div>
        </div>
        <div className={`stat-card ${warned ? 'warn' : 'ok'}`}>
          <div className="stat-value">{warned}</div>
          <div className="stat-label">con avisos</div>
        </div>
      </div>
      {data.globalFpm && (
        <div className="notice warn">
          Está activa la configuración global de PHP-FPM {data.globalFpm.version} (a2enconf): las webs sin manejador propio van a {data.globalFpm.target}.
        </div>
      )}
      {data.cronUnavailable && <div className="notice warn">Sin sudo no se leen los crontab de los usuarios: falta qué PHP usa cada cron.</div>}
      <label className="check note" style={{ marginBottom: 8 }}>
        <input type="checkbox" checked={onlyPhp} onChange={(e) => setOnlyPhp(e.target.checked)} /> Solo webs con PHP
      </label>
      {shown.length === 0 ? (
        <div className="empty-note">
          {data.sites.length === 0
            ? 'No se encontraron vhosts de Apache (sites-enabled ni conf.d).'
            : 'Ninguna web ejecuta PHP: todas son estáticas. Quita «Solo webs con PHP» para verlas.'}
        </div>
      ) : (
      <div className="result-table-wrap">
        <table className="result-table">
          <thead>
            <tr>
              <th>Web</th>
              <th>Aplicación</th>
              <th title="require.php de composer.json">Pide</th>
              <th>PHP de la web</th>
              <th>Cron</th>
              <th>Avisos</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((site, i) => (
              <tr key={`${site.name}#${i}`}>
                <td title={[...site.aliases, site.documentRoot ?? ''].filter(Boolean).join('\n')}>
                  <button className="link" onClick={() => site.files[0] && onOpenFile(site.files[0])} title={site.files.join('\n')}>
                    {site.name}
                  </button>{' '}
                  <span className="note">{site.ports.join(', ')}</span>
                </td>
                <td>{appLabel(site)}</td>
                <td className="mono">{site.app?.requirePhp ?? <span className="note">—</span>}</td>
                <td title={site.handler.kind === 'fpm' ? site.handler.target : undefined}>
                  {handlerLabel(site.handler)} {site.fullVersion && <span className="note">{site.fullVersion}</span>}
                </td>
                <td className="mono note" title={site.crons.map((c) => `${c.source}: ${c.line}`).join('\n')}>
                  {site.crons.length ? site.crons.map((c) => `${c.binary} (${c.version ?? '?'})`).join(', ') : '—'}
                </td>
                <td>
                  {site.warnings.length ? (
                    site.warnings.map((w) => (
                      <div key={w} style={{ color: 'var(--warn)' }}>
                        {w}
                      </div>
                    ))
                  ) : site.app && site.app.kind !== 'static' ? (
                    <span style={{ color: 'var(--ok)' }}>✓</span>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      )}
    </>
  )
}

// ── Registro ───────────────────────────────────────────────────────────────

function LogsTab({ call, sudo, server }: { call: Call; sudo: boolean; server: ServerSummary }) {
  const pools = useLoad(useCallback(() => call('php.pools', { sudo }), [call, sudo]))
  if (pools.loading && !pools.data) return <div className="empty-note loading">Buscando los registros…</div>
  if (pools.error) return <div className="notice error">{pools.error}</div>
  const logs = pools.data!.logs
  const denied = logs.filter((l) => l.denied)
  return (
    <>
      {denied.length > 0 && <div className="notice warn">Sin permiso para leer {denied.map((l) => l.path).join(', ')}: activa «Usar sudo».</div>}
      <FileLog server={server} files={logs.filter((l) => !l.denied).map((l) => l.path)} title="Registro de PHP-FPM" />
    </>
  )
}
