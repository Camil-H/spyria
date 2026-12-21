import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gatewayImage } from '@spyria/db/testing'
import { waitFor } from './testing/testing.ts'

const docker = (...args: string[]) => Bun.spawnSync(['docker', ...args], { stderr: 'pipe' })
const hasDocker = docker('info').exitCode === 0
const containerName = `spyria-test-gateway-config-${process.pid}`
const configFolder = mkdtempSync(join(tmpdir(), 'spyria-gateway-config-'))
const admin = { user: 'spyria-test', password: 'spyria-test-gateway-password' }
const authorization = `Basic ${btoa(`${admin.user}:${admin.password}`)}`
const sqliteStore = (file: string) => ({ enabled: true, type: 'sqlite', config: { path: `/app/data/${file}` } })

afterAll(() => {
  docker('rm', '-fv', containerName)
  rmSync(configFolder, { recursive: true, force: true })
})

const gatewayUrl = () => {
  const published = docker('port', containerName, '8080/tcp').stdout.toString().trim().split('\n')[0] ?? ''
  return `http://${published}`
}
const clientConfig = async () => {
  const response = await fetch(`${gatewayUrl()}/api/config`, { headers: { authorization } })
  return ((await response.json()) as { client_config: Record<string, unknown> }).client_config
}
const startedGateway = async (action: 'start' | 'restart') => {
  expect(docker(action, containerName).exitCode).toBe(0)
  try {
    await waitFor(isAnswering, 60_000)
  } catch (error) {
    throw new Error(`${error}\n${docker('logs', '--tail', '40', containerName).stderr.toString()}`)
  }
}
const isAnswering = async () => {
  try {
    return (await fetch(`${gatewayUrl()}/api/config`, { headers: { authorization } })).ok
  } catch {
    return false
  }
}

test.skipIf(!hasDocker)(
  'an upgraded gateway whose store kept the old MCP protocol cap lifts it at its next start, so a tool server on a newer protocol connects',
  async () => {
    const shippedConfig = JSON.parse(readFileSync(new URL('../../../deploy/bifrost.json', import.meta.url), 'utf8'))
    const configFile = join(configFolder, 'config.json')
    writeFileSync(
      configFile,
      JSON.stringify({ ...shippedConfig, config_store: sqliteStore('config.db'), logs_store: sqliteStore('logs.db') }),
    )
    const created = docker(
      ...['create', '--name', containerName, '-p', '127.0.0.1::8080', '-v', '/app/data'],
      ...['-e', 'BIFROST_ENCRYPTION_KEY=spyria-test-gateway-encryption-key', '-e', 'BIFROST_SETUP_TOKEN=spyria-test'],
      ...['-e', `BIFROST_ADMIN_USER=${admin.user}`, '-e', `BIFROST_ADMIN_PASSWORD=${admin.password}`],
      ...['-e', 'SPYRIA_GATEWAY_OAUTH_BASE=http://localhost/gateway-oauth', gatewayImage],
    )
    expect(created.exitCode).toBe(0)
    expect(docker('cp', configFile, `${containerName}:/app/data/config.json`).exitCode).toBe(0)
    await startedGateway('start')

    const capKeptByTheUpgrade = { ...(await clientConfig()), mcp_max_protocol_version: '2025-06-18' }
    const stored = await fetch(`${gatewayUrl()}/api/config`, {
      method: 'PUT',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ client_config: capKeptByTheUpgrade }),
    })
    expect(stored.status).toBe(200)
    expect((await clientConfig()).mcp_max_protocol_version).toBe('2025-06-18')

    await startedGateway('restart')
    expect((await clientConfig()).mcp_max_protocol_version).toBe('auto')
  },
  180_000,
)
