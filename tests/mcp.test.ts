import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrateProdAccess, type McpActivity, type McpApprovalRequest } from '@shared/mcp'
import { SUDO_PASSWORD_REQUIRED } from '@shared/modules'
import type { ServerConfig } from '@shared/types'
import { buildMcpb, listTools } from '../src/main/mcp/bundle'
import { McpController } from '../src/main/mcp/server'
import type { ServerSession } from '../src/main/ssh/sessions'

const BRIDGE = join(import.meta.dirname, '../src/mcp-bridge/bridge.cjs')
let nextPort = 47900 + Math.floor(Math.random() * 50) * 2

const server = (id: string, name: string, environment: ServerConfig['environment'] = 'dev'): ServerConfig => ({
  id,
  name,
  host: `${id}.example.com`,
  port: 22,
  username: 'admin',
  authMethod: 'agent',
  privateKeyPath: '',
  environment,
  initialPath: '',
  modules: ['security']
})

const SSH_EVENTS = [
  { time: 't1', kind: 'failed', user: 'root', ip: '203.0.113.5', method: 'password', pid: 1 },
  { time: 't2', kind: 'failed', user: 'admin', ip: '203.0.113.5', method: 'password', pid: 2 },
  { time: 't3', kind: 'invalid', user: 'oracle', ip: '198.51.100.7', method: null, pid: 3 },
  { time: 't4', kind: 'accepted', user: 'admin', ip: '192.0.2.10', method: 'publickey', pid: 4 }
]

/** Lee las entradas de un zip sin zip64 (como los que genera createZip). */
function unzip(zip: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>()
  let offset = 0
  while (zip.readUInt32LE(offset) === 0x04034b50) {
    const size = zip.readUInt32LE(offset + 18)
    const nameLength = zip.readUInt16LE(offset + 26)
    const extra = zip.readUInt16LE(offset + 28)
    const name = zip.toString('utf8', offset + 30, offset + 30 + nameLength)
    const start = offset + 30 + nameLength + extra
    out.set(name, inflateRawSync(zip.subarray(start, start + size)))
    offset = start + size
  }
  return out
}

describe('servidor MCP', () => {
  let dir: string
  let port: number
  let mcp: McpController
  let activity: McpActivity[]
  let calls: { call: string; args: unknown }[]
  let execs: { command: string; sudo: boolean }[]
  let opened: string[]
  let answer: boolean | null
  let asked: McpApprovalRequest[]

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'gestor-mcp-'))
    port = nextPort++
    activity = []
    calls = []
    execs = []
    opened = []
    asked = []
    answer = true
    const fakeSession = (id: string) => ({ id, client: { on: () => {} }, close: () => {} }) as unknown as ServerSession
    mcp = new McpController({
      dataDir: dir,
      version: '0.0.0-test',
      servers: async () => [server('a', 'Web'), server('b', 'BD'), server('p', 'Prod', 'prod')],
      appSessions: { isConnected: (id) => id === 'a', get: (id) => fakeSession(id) },
      openSession: async (config) => {
        opened.push(config.id)
        return fakeSession(config.id)
      },
      call: (async (_s: ServerSession, call: string, args: unknown) => {
        calls.push({ call, args })
        if (call === 'security.ssh') return { events: SSH_EVENTS, source: 'journal' }
        if (call === 'security.sessions') return { who: [], last: '' }
        if (call === 'security.firewall') throw new Error(SUDO_PASSWORD_REQUIRED)
        if (call === 'security.ban') return undefined
        if (call === 'performance.sample') {
          const n = calls.filter((c) => c.call === 'performance.sample').length
          return {
            at: n * 2000,
            uptime: 1000 + n * 2,
            cpus: 2,
            cpu: n === 1 ? [100, 0, 50, 800, 50, 0, 0, 0] : [160, 0, 70, 900, 70, 0, 0, 0],
            load: [0.5, 0.4, 0.3],
            memTotal: 4000,
            memAvailable: 1000,
            swapTotal: 0,
            swapFree: 0,
            netRx: n * 1000,
            netTx: n * 100,
            diskRead: 0,
            diskWrite: n * 4096,
            disks: (args as { disks: boolean }).disks ? [{ filesystem: '/dev/vda1', type: 'ext4', mount: '/', size: 100, used: 90, available: 10 }] : null
          }
        }
        if (call === 'performance.history') return { status: 'missing', points: [], interval: null, collecting: null, warning: null }
        if (call === 'php.pools') {
          return {
            pools: [
              { version: '8.2', name: 'api', maxChildren: 10, rss: { total: 204800, average: 102400, max: 153600 }, pss: { total: 102400, average: 51200, max: 61440 } }
            ],
            masters: [{ version: '8.2', pid: 1, config: '/etc/php/8.2/fpm/php-fpm.conf', uptimeSeconds: 10, rssKb: 20480 }],
            logs: [],
            pssUnavailable: false
          }
        }
        if (call === 'php.sites') {
          const site = (name: string, kind: string, warnings: string[]) => ({ name, app: { kind }, warnings })
          return { sites: [site('api.example.com', 'laravel', ['El cron usa PHP 8.2 y la web 8.5.']), site('web.example.com', 'static', [])], cronUnavailable: false }
        }
        if (call === 'php.reload') return { ok: true, text: 'test is successful' }
        throw new Error(`inesperado ${call}`)
      }) as never,
      exec: async (_s, command, { sudo }) => {
        execs.push({ command, sudo })
        return { code: 0, stdout: 'hola\n', stderr: '', truncated: false }
      },
      geoLookup: async (ips) => Object.fromEntries(ips.map((ip) => [ip, ip.startsWith('203.') ? 'CN' : null])),
      onActivity: (e) => activity.push(e),
      onApproval: (request) => {
        asked.push(request)
        if (answer !== null) setTimeout(() => mcp.respondApproval(request.id, answer!), 0)
        return answer !== null
      }
    })
    await mcp.init()
    await mcp.setPort(port)
  })

  afterEach(async () => {
    await mcp.shutdown()
    await rm(dir, { recursive: true, force: true })
  })

  async function connect(token?: string): Promise<Client> {
    const status = await mcp.status()
    const transport = new StreamableHTTPClientTransport(new URL(status.url), {
      requestInit: { headers: { Authorization: `Bearer ${token ?? status.token}` } }
    })
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(transport)
    return client
  }

  const text = (result: Awaited<ReturnType<Client['callTool']>>) => (result.content as { text: string }[])[0]!.text

  it('está apagado por defecto, sin acceso a ningún servidor y con un token guardado', async () => {
    const status = await mcp.status()
    expect(status).toMatchObject({ enabled: false, running: false, access: {} })
    expect(status.token.length).toBeGreaterThanOrEqual(32)
    const stored = JSON.parse(await readFile(join(dir, 'mcp.json'), 'utf8'))
    expect(stored.token).toBe(status.token)
  })

  it('al migrar, «sin preguntar» en producción pasa a «con aprobación» (era lo que valía antes de 0.8.0)', () => {
    const environments = { a: 'dev', p: 'prod', q: 'prod' } as const
    expect(migrateProdAccess({ a: 'execute', p: 'execute', q: 'read' }, environments)).toEqual({ a: 'execute', p: 'confirm', q: 'read' })
    expect(migrateProdAccess({ a: 'execute', q: 'confirm' }, environments)).toBeNull()
  })

  it('migra una sola vez la configuración anterior; después «sin preguntar» en producción se respeta', async () => {
    const old = await mkdtemp(join(tmpdir(), 'gestor-mcp-old-'))
    const file = join(old, 'mcp.json')
    await writeFile(file, JSON.stringify({ enabled: false, port: 47999, token: 'x'.repeat(43), access: { p: 'execute', b: 'execute', a: 'read' } }))
    const controller = (dir: string) =>
      new McpController({
        dataDir: dir,
        version: '0.0.0-test',
        servers: async () => [server('a', 'Web'), server('b', 'BD'), server('p', 'Prod', 'prod')],
        appSessions: { isConnected: () => false, get: () => ({}) as ServerSession },
        openSession: async () => ({}) as ServerSession,
        call: (async () => undefined) as never,
        exec: async () => ({ code: 0, stdout: '', stderr: '', truncated: false }),
        geoLookup: async () => ({})
      })
    try {
      const first = controller(old)
      expect((await first.status()).access).toEqual({ p: 'confirm', b: 'execute', a: 'read' })
      expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ accessVersion: 2, token: 'x'.repeat(43), access: { p: 'confirm' } })

      await first.setAccess('p', 'execute')
      expect((await controller(old).status()).access.p).toBe('execute')
    } finally {
      await rm(old, { recursive: true, force: true })
    }
  })

  it('solo enseña los servidores con acceso y resume los datos', async () => {
    await mcp.setAccess('a', 'read')
    await mcp.setEnabled(true)
    const client = await connect()
    const servers = JSON.parse(text(await client.callTool({ name: 'list_servers', arguments: {} })))
    expect(servers).toMatchObject([{ id: 'a', access: 'read', connected: true }])

    const hidden = await client.callTool({ name: 'active_sessions', arguments: { server: 'BD' } })
    expect(hidden.isError).toBe(true)
    expect(text(hidden)).toMatch(/con acceso/)

    const data = JSON.parse(text(await client.callTool({ name: 'ssh_access_report', arguments: { server: 'web', hours: 168 } })))
    expect(calls).toEqual([{ call: 'security.ssh', args: { sudo: true, hours: 168 } }])
    expect(data.totals).toMatchObject({ failedAttempts: 3, distinctFailingIps: 2, acceptedLogins: 1 })
    expect(data.topFailingIps[0]).toMatchObject({ ip: '203.0.113.5', attempts: 2, country: 'CN', users: ['root', 'admin'] })

    const fw = await client.callTool({ name: 'firewall_status', arguments: { server: 'a' } })
    expect(text(fw)).toMatch(/contraseña de sudo/)
    await client.close()
    expect(activity.map((a) => [a.tool, a.ok])).toEqual([
      ['list_servers', true],
      ['active_sessions', false],
      ['ssh_access_report', true],
      ['firewall_status', false]
    ])
  })

  it('rendimiento: valores de ahora y aviso si no hay histórico', async () => {
    await mcp.setAccess('a', 'read')
    await mcp.setEnabled(true)
    const client = await connect()
    const data = JSON.parse(text(await client.callTool({ name: 'server_performance', arguments: { server: 'Web', hours: 168 } })))
    await client.close()
    expect(calls.map((c) => c.call)).toEqual(['performance.sample', 'performance.sample', 'performance.history'])
    expect(calls[2]!.args).toEqual({ hours: 168 })
    expect(data.current).toMatchObject({
      cpuPercent: 40,
      iowaitPercent: 10,
      cpus: 2,
      memory: { totalBytes: 4000, usedBytes: 3000, percent: 75 },
      network: { rxBytesPerSec: 500, txBytesPerSec: 50 },
      disk: { writeBytesPerSec: 2048 },
      filesystems: [{ mount: '/', percent: 90 }]
    })
    expect(data.history).toMatchObject({ status: 'missing' })
    expect(data.history.note).toMatch(/sysstat/)
  })

  it('con solo lectura no deja ejecutar', async () => {
    await mcp.setAccess('a', 'read')
    await mcp.setEnabled(true)
    const client = await connect()
    const result = await client.callTool({ name: 'run_command', arguments: { server: 'a', command: 'id' } })
    expect(result.isError).toBe(true)
    expect(text(result)).toMatch(/solo lectura/)
    expect(execs).toEqual([])
    expect(asked).toEqual([])
    await client.close()
  })

  it('con aprobación pregunta antes de ejecutar y respeta el rechazo', async () => {
    await mcp.setAccess('a', 'confirm')
    await mcp.setEnabled(true)
    const client = await connect()
    const ok = JSON.parse(text(await client.callTool({ name: 'run_command', arguments: { server: 'a', command: 'uptime', sudo: true } })))
    expect(ok).toMatchObject({ exitCode: 0, stdout: 'hola\n' })
    expect(asked[0]).toMatchObject({ serverName: 'Web', detail: 'uptime', sudo: true })
    expect(execs).toEqual([{ command: 'uptime', sudo: true }])

    answer = false
    const no = await client.callTool({ name: 'fail2ban_ban', arguments: { server: 'a', jail: 'sshd', ip: '203.0.113.5' } })
    expect(no.isError).toBe(true)
    expect(text(no)).toMatch(/rechazado/)
    expect(calls.some((c) => c.call === 'security.ban')).toBe(false)

    // Sin ventana que conteste, se rechaza al momento.
    answer = null
    const nobody = await client.callTool({ name: 'run_command', arguments: { server: 'a', command: 'id' } })
    expect(nobody.isError).toBe(true)
    await client.close()
    expect(activity.find((a) => a.tool === 'run_command' && a.ok)?.detail).toBe('sudo uptime')
  })

  it('«sin preguntar» ejecuta directamente, también en producción, y el agente sabe el entorno', async () => {
    await mcp.setAccess('b', 'execute')
    await mcp.setAccess('p', 'execute')
    await mcp.setEnabled(true)
    const client = await connect()
    await client.callTool({ name: 'run_command', arguments: { server: 'BD', command: 'df -h' } })
    await client.callTool({ name: 'run_command', arguments: { server: 'Prod', command: 'df -h' } })
    expect(asked).toEqual([])
    expect(execs.map((e) => e.command)).toEqual(['df -h', 'df -h'])
    const servers = JSON.parse(text(await client.callTool({ name: 'list_servers', arguments: {} })))
    expect(servers.find((s: { id: string }) => s.id === 'p')).toMatchObject({ environment: 'prod', access: 'execute' })
    // BD y Prod no están conectados en la app: el agente abre su propia conexión (una por servidor).
    await client.callTool({ name: 'run_command', arguments: { server: 'BD', command: 'free' } })
    expect(opened).toEqual(['b', 'p'])
    await client.close()
  })

  it('PHP: lectura con solo lectura; recargar FPM pide ejecución y aprobación', async () => {
    await mcp.setAccess('a', 'read')
    await mcp.setEnabled(true)
    const client = await connect()
    const pools = JSON.parse(text(await client.callTool({ name: 'php_fpm_pools', arguments: { server: 'Web' } })))
    expect(pools).toMatchObject({ memoryKind: 'pss', pools: [{ name: 'api', memory: { averageMb: 50, maxMb: 60 }, worstCaseMb: 500 }], masters: [{ rssMb: 20 }] })
    const sites = JSON.parse(text(await client.callTool({ name: 'php_sites', arguments: { server: 'Web' } })))
    expect(sites).toMatchObject({ totalSites: 2, withWarnings: 1, sites: [{ name: 'api.example.com' }] })
    expect(calls.map((c) => c.args)).toEqual([{ sudo: true }, { sudo: true }])

    const denied = await client.callTool({ name: 'php_fpm_reload', arguments: { server: 'Web', version: '8.2' } })
    expect(text(denied)).toMatch(/solo lectura/)
    const bad = await client.callTool({ name: 'php_fpm_reload', arguments: { server: 'Web', version: '8.2; reboot' } })
    expect(bad.isError).toBe(true)

    await mcp.setAccess('a', 'confirm')
    const ok = JSON.parse(text(await client.callTool({ name: 'php_fpm_reload', arguments: { server: 'Web', version: '8.2' } })))
    expect(ok).toEqual({ ok: true, text: 'test is successful' })
    expect(asked[0]).toMatchObject({ title: 'Probar y recargar PHP-FPM 8.2', sudo: true })
    expect(calls.at(-1)).toEqual({ call: 'php.reload', args: { version: '8.2' } })
    await client.close()
  })

  it('rechaza peticiones sin token, con token antiguo, desde navegador o con otro Host', async () => {
    await mcp.setEnabled(true)
    const { url, token } = await mcp.status()
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
    expect((await fetch(url, { method: 'POST', headers, body })).status).toBe(401)
    expect((await fetch(url, { method: 'POST', headers: { ...headers, authorization: 'Bearer x' }, body })).status).toBe(401)
    const auth = { ...headers, authorization: `Bearer ${token}` }
    expect((await fetch(url, { method: 'POST', headers: { ...auth, origin: 'https://evil.example' }, body })).status).toBe(401)
    expect((await fetch(url.replace('127.0.0.1', 'localhost'), { method: 'POST', headers: auth, body })).status).toBe(200)

    await mcp.regenerateToken()
    expect((await fetch(url, { method: 'POST', headers: auth, body })).status).toBe(401)
  })

  it('al borrar un servidor se olvida su acceso', async () => {
    await mcp.setAccess('b', 'confirm')
    await mcp.forgetServer('b')
    expect((await mcp.status()).access).toEqual({})
    expect(JSON.parse(await readFile(join(dir, 'mcp.json'), 'utf8')).access).toEqual({})
  })

  it('genera una extensión .mcpb con manifest, puente e icono', async () => {
    const tools = await listTools(mcp.createMcpServer())
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['ssh_access_report', 'run_command', 'service_action']))
    const zip = buildMcpb({ version: '9.9.9', dataDir: dir, bridgeSource: await readFile(BRIDGE, 'utf8'), tools, icon: Buffer.from('png') })
    const files = unzip(zip)
    expect([...files.keys()]).toEqual(['manifest.json', 'server/index.js', 'icon.png'])
    const manifest = JSON.parse(files.get('manifest.json')!.toString())
    expect(manifest).toMatchObject({ name: 'gestor-ssh', version: '9.9.9', server: { mcp_config: { env: { GESTOR_SSH_DATA_DIR: dir } } } })
    const bridge = files.get('server/index.js')!.toString()
    expect(bridge).not.toContain('/*@@')
    expect(bridge).toContain('"9.9.9"')
  })

  it('el puente stdio reenvía a la app y contesta solo si está apagada', async () => {
    await mcp.setAccess('a', 'read')
    const tools = await listTools(mcp.createMcpServer())
    const zip = buildMcpb({ version: '9.9.9', dataDir: dir, bridgeSource: await readFile(BRIDGE, 'utf8'), tools, icon: null })
    const bridgePath = join(dir, 'bridge.cjs')
    await writeFile(bridgePath, unzip(zip).get('server/index.js')!)

    const talk = (messages: object[]) =>
      new Promise<{ id: number; result?: { content?: { text: string }[]; isError?: boolean; tools?: unknown[] } }[]>((resolve, reject) => {
        const child = spawn(process.execPath, [bridgePath], { env: { ...process.env, GESTOR_SSH_DATA_DIR: dir } })
        let out = ''
        child.stdout.on('data', (d) => (out += d))
        child.on('error', reject)
        child.on('close', () => resolve(out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))))
        child.stdin.end(messages.map((m) => JSON.stringify(m)).join('\n') + '\n')
      })
    const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }
    const list = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_servers', arguments: {} } }

    // Apagado: el puente contesta él mismo y explica qué hacer.
    const offline = await talk([init, list])
    expect(offline.find((m) => m.id === 2)!.result!.isError).toBe(true)
    expect(offline.find((m) => m.id === 2)!.result!.content![0]!.text).toMatch(/no está abierto/)

    await mcp.setEnabled(true)
    const online = await talk([init, list])
    expect(JSON.parse(online.find((m) => m.id === 2)!.result!.content![0]!.text)).toMatchObject([{ id: 'a' }])
  })
})
