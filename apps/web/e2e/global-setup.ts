import { execFile, spawn } from 'node:child_process'
import { openSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createDatabase } from '@spyria/db/postgres'
import {
  buildTemplateDatabase,
  busyPortsOf,
  databaseUrlOf,
  describeProcesses,
  dropDatabase,
  httpStatusOf,
  listenersOn,
  noteTestStack,
  type ProcessRow,
  processTable,
  startTestDex,
  startTestGateway,
  startTestPostgres,
  stopLeftoverZeroCaches,
  testGatewayAdmin,
} from '@spyria/db/testing'
import {
  billedServerUrl,
  billedViteUrl,
  e2eNewerSpyriaVersion,
  e2eSpyriaVersion,
  fakeMcpUrl,
  gatewayPort,
  gatewayUrl,
  oneOrganizationServerUrl,
  oneOrganizationViteUrl,
  serverUrl,
  ssoServerUrl,
  ssoViteUrl,
  templateDatabaseName,
  viteUrl,
  workerZeroCachePorts,
} from './stack-ports.ts'

const repositoryRoot = new URL('../../../', import.meta.url).pathname
const e2eBuild = ['--mode', 'e2e', '--outDir', 'node_modules/.e2e-dist']

const sweptPorts = [
  new URL(serverUrl).port,
  new URL(viteUrl).port,
  new URL(fakeMcpUrl).port,
  new URL(ssoServerUrl).port,
  new URL(ssoViteUrl).port,
  new URL(oneOrganizationServerUrl).port,
  new URL(oneOrganizationViteUrl).port,
  new URL(billedServerUrl).port,
  new URL(billedViteUrl).port,
  ...workerZeroCachePorts,
]
const terminate = (reason: string, targets: readonly ProcessRow[]) => {
  for (const target of targets) {
    noteTestStack(`SIGTERM to ${describeProcesses([target]).join('')}, ${reason}`)
    try {
      process.kill(target.pid, 'SIGTERM')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
}

const stopWorkerZeroCaches = () => stopLeftoverZeroCaches(workerZeroCachePorts).catch(() => {})

const sweepLeftovers = async () => {
  await stopWorkerZeroCaches()
  terminate('a leftover listener on a test port', listenersOn(sweptPorts))
  for (let attempt = 1; ; attempt++) {
    const busyPorts = await busyPortsOf(sweptPorts)
    if (busyPorts.length === 0) break
    if (attempt === 100)
      throw new Error(
        `Ports ${busyPorts.join(', ')} are still in use after the sweep, held by: ${describeProcesses(listenersOn(busyPorts)).join('; ') || 'processes lsof could not list'}`,
      )
    await sleep(100)
  }
  const admin = createDatabase(databaseUrlOf('postgres')).$client
  const leftoverDatabases = await admin<{ name: string }[]>`
    select datname as name from pg_database where datname like 'spyria\\_e2e\\_w%'`
  await admin.end()
  for (const { name } of leftoverDatabases) await dropDatabase(name)
  removeWorkerHosts()
}

const removeWorkerHosts = () =>
  terminate(
    'a worker runtime host',
    processTable().filter(({ command }) => command.includes(`${repositoryRoot}apps/host/src/main.ts ${serverUrl}/h/`)),
  )

const startDetached = async (command: string[], cwd: string, env: Record<string, string>, readyUrl: string) => {
  const [executable = '', ...args] = command
  const port = new URL(readyUrl).port
  const holders = await busyPortsOf([port])
  if (holders.length > 0)
    throw new Error(
      `${command.join(' ')} cannot start: port ${port} is held by ${describeProcesses(listenersOn([port])).join('; ') || 'a process lsof could not list'}`,
    )
  const logPath = join(tmpdir(), `spyria-e2e-${port}.log`)
  const logFile = openSync(logPath, 'w')
  const child = spawn(executable, args, {
    cwd,
    env: { ...process.env, ...env },
    detached: true,
    stdio: ['ignore', logFile, logFile],
  })
  child.on('exit', (code, signal) =>
    writeSync(logFile, `\n${command.join(' ')} exited with ${signal ?? code} at ${new Date().toISOString()}\n`),
  )
  for (let attempt = 1; typeof (await httpStatusOf(readyUrl)) !== 'number'; attempt++) {
    if (attempt === 400) throw new Error(`${command.join(' ')} did not start`)
    await sleep(50)
  }
  const strangers = listenersOn([port]).filter(({ group }) => group > 0 && group !== child.pid)
  if (child.exitCode !== null || child.signalCode !== null || strangers.length > 0)
    throw new Error(
      `${command.join(' ')} exited with ${child.signalCode ?? child.exitCode ?? 'nothing yet'} while port ${port} answered from ${describeProcesses(strangers).join('; ') || 'another process'}: see ${logPath}`,
    )
  noteTestStack(`started ${command.join(' ')} as process group ${child.pid} on port ${port}`)
  return () => {
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error(
        `${command.join(' ')} exited during the run with ${child.signalCode ?? child.exitCode}: see ${logPath}`,
      )
    const members = describeProcesses(processTable().filter(({ group }) => group === child.pid))
    noteTestStack(
      `SIGTERM to process group ${child.pid} (${command.join(' ')}) at the end of the run: ${members.join('; ')}`,
    )
    process.kill(-(child.pid ?? 0), 'SIGTERM')
  }
}

export default async function globalSetup() {
  await startTestPostgres()
  await sweepLeftovers()
  const webBuild =
    process.env.SPYRIA_E2E_WEB_BUILT === 'true'
      ? Promise.resolve()
      : promisify(execFile)('bun', ['run', 'build', ...e2eBuild], { cwd: `${repositoryRoot}apps/web` })
  const [
    ,
    ,
    stopServer,
    stopVite,
    [stopSsoServer, stopOneOrganizationServer, stopBilledServer],
    stopSsoVite,
    stopOneOrganizationVite,
    stopBilledVite,
  ] = await Promise.all([
    buildTemplateDatabase(templateDatabaseName),
    startTestGateway({
      name: 'e2e',
      port: gatewayPort,
      fakeLlmUrl: `http://host.docker.internal:${new URL(serverUrl).port}/fake-llm`,
      oauthBase: `${viteUrl}/gateway-oauth`,
    }),
    startDetached(
      ['bun', 'src/testing/test-server.ts'],
      `${repositoryRoot}apps/server`,
      {
        PORT: new URL(serverUrl).port,
        SPYRIA_APP_ORIGIN: viteUrl,
        SPYRIA_GATEWAY_URL: gatewayUrl,
        SPYRIA_GATEWAY_ADMIN_USER: testGatewayAdmin.user,
        SPYRIA_GATEWAY_ADMIN_PASSWORD: testGatewayAdmin.password,
        SPYRIA_GATEWAY_OAUTH_BASE: `${viteUrl}/gateway-oauth`,
        SPYRIA_FAKE_MCP_PORT: new URL(fakeMcpUrl).port,
        SPYRIA_E2E_VERSION: e2eSpyriaVersion,
        SPYRIA_E2E_NEWER_VERSION: e2eNewerSpyriaVersion,
        SPYRIA_BILLING: 'stripe',
        SPYRIA_ENTERPRISE_URL: 'mailto:sales@example.com',
      },
      `${serverUrl}/health`,
    ),
    webBuild.then(() =>
      startDetached(
        ['bunx', 'vite', 'preview', ...e2eBuild, '--port', new URL(viteUrl).port],
        `${repositoryRoot}apps/web`,
        { SPYRIA_SERVER_URL: serverUrl },
        viteUrl,
      ),
    ),
    startTestDex().then(() =>
      Promise.all([
        startDetached(
          ['bun', 'src/testing/sso-test-server.ts'],
          `${repositoryRoot}apps/server`,
          { PORT: new URL(ssoServerUrl).port, SPYRIA_APP_ORIGIN: ssoViteUrl, SPYRIA_ORGANIZATIONS: 'several' },
          `${ssoServerUrl}/health`,
        ),
        startDetached(
          ['bun', 'src/testing/sso-test-server.ts'],
          `${repositoryRoot}apps/server`,
          {
            PORT: new URL(oneOrganizationServerUrl).port,
            SPYRIA_APP_ORIGIN: oneOrganizationViteUrl,
            SPYRIA_ORGANIZATIONS: 'one',
          },
          `${oneOrganizationServerUrl}/health`,
        ),
        startDetached(
          ['bun', 'src/testing/sso-test-server.ts'],
          `${repositoryRoot}apps/server`,
          {
            PORT: new URL(billedServerUrl).port,
            SPYRIA_APP_ORIGIN: billedViteUrl,
            SPYRIA_ORGANIZATIONS: 'several',
            SPYRIA_BILLING: 'stripe',
            SPYRIA_TERMS_URL: 'https://example.com/terms',
            SPYRIA_PRIVACY_URL: 'https://example.com/privacy',
          },
          `${billedServerUrl}/health`,
        ),
      ]),
    ),
    webBuild.then(() =>
      startDetached(
        ['bunx', 'vite', 'preview', ...e2eBuild, '--port', new URL(ssoViteUrl).port],
        `${repositoryRoot}apps/web`,
        { SPYRIA_SERVER_URL: ssoServerUrl },
        ssoViteUrl,
      ),
    ),
    webBuild.then(() =>
      startDetached(
        ['bunx', 'vite', 'preview', ...e2eBuild, '--port', new URL(oneOrganizationViteUrl).port],
        `${repositoryRoot}apps/web`,
        { SPYRIA_SERVER_URL: oneOrganizationServerUrl },
        oneOrganizationViteUrl,
      ),
    ),
    webBuild.then(() =>
      startDetached(
        ['bunx', 'vite', 'preview', ...e2eBuild, '--port', new URL(billedViteUrl).port],
        `${repositoryRoot}apps/web`,
        { SPYRIA_SERVER_URL: billedServerUrl },
        billedViteUrl,
      ),
    ),
  ])
  const toolServers = await fetch(`${serverUrl}/test/tool-servers`, { method: 'POST' })
  if (!toolServers.ok) throw new Error(`Setting up the test tool servers failed with ${toolServers.status}`)
  return async () => {
    const failures = [
      stopVite,
      stopServer,
      stopSsoVite,
      stopSsoServer,
      stopOneOrganizationVite,
      stopOneOrganizationServer,
      stopBilledVite,
      stopBilledServer,
    ].flatMap((stop) => {
      try {
        stop()
        return []
      } catch (error) {
        return [error]
      }
    })
    removeWorkerHosts()
    await stopWorkerZeroCaches()
    if (failures.length > 0) throw failures[0]
  }
}
