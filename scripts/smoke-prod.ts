import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pruneBuildCache } from './build-cache.ts'

const repositoryRoot = new URL('..', import.meta.url).pathname
const composeFiles = ['compose.prod.yml', 'compose.build.yml'].flatMap((file) => [
  '-f',
  `${repositoryRoot}deploy/${file}`,
])
const deployment = `spyria-smoke-${randomBytes(4).toString('hex')}`
const secretOf = () => randomBytes(32).toString('hex')
const freePort = () => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() })
  const { port } = probe
  probe.stop(true)
  return port
}
const localPort = freePort()
const serverUrl = `http://127.0.0.1:${localPort}`
const environmentDirectory = mkdtempSync(join(tmpdir(), `${deployment}-`))
const environmentFile = join(environmentDirectory, '.env')
const smokeEnvironment = {
  SPYRIA_DEPLOYMENT: deployment,
  SPYRIA_VERSION: 'dev',
  SPYRIA_APP_ORIGIN: 'https://localhost',
  SPYRIA_TOKEN_SECRET: secretOf(),
  SPYRIA_SECRETS_KEY: secretOf(),
  SPYRIA_SETUP_TOKEN: secretOf(),
  SPYRIA_GATEWAY_ADMIN_USER: `admin-${secretOf().slice(0, 8)}`,
  SPYRIA_GATEWAY_ADMIN_PASSWORD: secretOf(),
  SPYRIA_GATEWAY_ENCRYPTION_KEY: secretOf(),
  SPYRIA_GATEWAY_SETUP_TOKEN: secretOf(),
  SPYRIA_GATEWAY_DB_PASSWORD: secretOf(),
  SPYRIA_POSTGRES_PASSWORD: secretOf(),
  SPYRIA_ZERO_ADMIN_PASSWORD: secretOf(),
  SPYRIA_UPDATER_TOKEN: secretOf(),
  SPYRIA_INSTALL_FOLDER: environmentDirectory,
  SPYRIA_INSTALL_USER: `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
  SPYRIA_LOCAL_PORT: String(localPort),
}
const isSettingOfThisFile = (name: string) => /^(SPYRIA_|COMPOSE_|OTEL_|CLOUDFLARE_)/.test(name)
const shellEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !isSettingOfThisFile(name)))

const run = (command: string[]) =>
  Bun.spawnSync(command, { cwd: repositoryRoot, env: shellEnvironment, stdout: 'inherit', stderr: 'inherit' }).exitCode
const output = (command: string[]) =>
  Bun.spawnSync(command, { env: shellEnvironment, stdout: 'pipe', stderr: 'pipe' }).stdout.toString().trim()
const compose = (...composeArguments: string[]) =>
  run(['docker', 'compose', '--env-file', environmentFile, ...composeFiles, ...composeArguments])
const step = (message: string) => console.log(`[smoke ${new Date().toISOString().slice(11, 19)}] ${message}`)
const check = (isPassed: boolean, message: string) => {
  if (!isPassed) throw new Error(message)
  step(`ok: ${message}`)
}

const builtImagesCommand = [
  'docker',
  'image',
  'ls',
  '-aq',
  '--filter',
  `label=com.docker.compose.project=${deployment}`,
]
const leftoversOf = () =>
  [
    ['docker', 'ps', '-aq', '--filter', `name=${deployment}`],
    ['docker', 'volume', 'ls', '-q', '--filter', `name=${deployment}`],
    ['docker', 'network', 'ls', '-q', '--filter', `name=${deployment}`],
    builtImagesCommand,
  ].flatMap((command) => output(command).split('\n').filter(Boolean))

let isTornDown = false
const tearDown = () => {
  if (isTornDown) return
  isTornDown = true
  step(`tearing down ${deployment}`)
  compose('down', '--volumes', '--remove-orphans', '--timeout', '15')
  run(['docker', 'image', 'rm', '--force', ...new Set(output(builtImagesCommand).split('\n').filter(Boolean))])
  pruneBuildCache()
  rmSync(environmentDirectory, { recursive: true, force: true })
}
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => {
    tearDown()
    process.exit(1)
  })

const smoke = async () => {
  if (!existsSync(`${repositoryRoot}apps/agent/image-id`))
    throw new Error('apps/agent/image-id is missing: run bun run agent:build first')
  const environmentText = Object.entries(smokeEnvironment).map(([name, value]) => `${name}=${value}\n`)
  writeFileSync(environmentFile, environmentText.join(''), { mode: 0o600 })
  step(`starting ${deployment} (server on ${serverUrl})`)
  if (compose('up', '-d', '--build', '--wait', '--wait-timeout', '600') !== 0) {
    compose('ps', '-a')
    compose('logs', '--tail', '40')
    throw new Error('the production stack did not become healthy')
  }
  const health = await fetch(`${serverUrl}/health`)
  check(health.status === 200 && (await health.json()).status === 'ok', '/health answers 200 {status: ok}')
  const page = await fetch(`${serverUrl}/`)
  const html = await page.text()
  check(page.status === 200 && html.includes('<div id="root">'), '/ serves the web app')
  check(page.headers.get('cache-control') === 'no-cache', 'index.html is no-cache')
  const assetPath = html.match(/\/assets\/[\w-]+\.js/)?.[0]
  check(assetPath !== undefined, `index.html references a hashed asset (${assetPath})`)
  const asset = await fetch(`${serverUrl}${assetPath}`)
  await asset.arrayBuffer()
  check(asset.status === 200, `${assetPath} answers 200`)
  check(
    asset.headers.get('cache-control') === 'public, max-age=31536000, immutable',
    'the hashed asset is cached for a year, immutable',
  )
  for (const [encoding, path] of [
    ['br', '/'],
    ['br', assetPath],
    ['gzip', assetPath],
  ] as const) {
    const compressed = await fetch(`${serverUrl}${path}`, { headers: { 'accept-encoding': encoding } })
    const identity = await fetch(`${serverUrl}${path}`, { headers: { 'accept-encoding': 'identity' } })
    const [compressedText, identityText] = [await compressed.text(), await identity.text()]
    check(
      compressed.headers.get('content-encoding') === encoding &&
        compressed.headers.get('vary') === 'accept-encoding' &&
        identity.headers.get('content-encoding') === null &&
        compressedText === identityText,
      `${path} is served precompressed with ${encoding} (Vary: accept-encoding) and as is without it`,
    )
  }
  check(
    output(['docker', 'port', `${deployment}-gateway`]) === '',
    'the gateway publishes no port: its admin API answers on the Compose network only',
  )
  check(
    output(['docker', 'port', `${deployment}-updater`]) === '',
    'the updater publishes no port: it answers the server on the Compose network only',
  )
  const updaterStatus = output([
    'docker',
    'exec',
    `${deployment}-server`,
    'bun',
    '-e',
    "fetch('http://updater:8080/status', { headers: { authorization: 'Bearer ' + process.env.SPYRIA_UPDATER_TOKEN } }).then((response) => response.text()).then(console.log)",
  ])
  check(
    updaterStatus === JSON.stringify({ version: 'dev', isAvailable: true, upgrade: null }),
    `the updater answers the server with the version of the install (${updaterStatus})`,
  )
  const gatewayAdminThroughServer = await fetch(`${serverUrl}/gateway-oauth/api/governance/virtual-keys`)
  await gatewayAdminThroughServer.arrayBuffer()
  check(
    gatewayAdminThroughServer.status === 404,
    'the server forwards the OAuth callback only, never the gateway admin API',
  )
  const authMode = await (await fetch(`${serverUrl}/auth/mode`)).json()
  check(
    authMode.authMode === 'sso' &&
      authMode.isBeingSetUp === true &&
      authMode.canCreateWorkspace === false &&
      Array.isArray(authMode.accountProviders) &&
      authMode.accountProviders.length === 0,
    '/auth/mode says the deployment is being set up, offers no account provider without an account app, and refuses creating a workspace without the setup link',
  )
  const setupMode = await (
    await fetch(`${serverUrl}/auth/mode?${new URLSearchParams({ setup: smokeEnvironment.SPYRIA_SETUP_TOKEN })}`)
  ).json()
  check(setupMode.canCreateWorkspace === true, '/auth/mode offers creating the first workspace with the setup token')
  const zeroKeepalive = await fetch(`${serverUrl}/zero/keepalive`)
  await zeroKeepalive.arrayBuffer()
  check(zeroKeepalive.status === 200, 'the server forwards /zero/keepalive to zero-cache')
  const zeroAnswer = await new Promise<string>((resolve) => {
    const socket = new WebSocket(`${serverUrl.replace('http', 'ws')}/zero/sync/v51/connect`)
    socket.onmessage = (event) => resolve(`message ${String(event.data).slice(0, 80)}`)
    socket.onclose = (event) => resolve(`close ${event.code}`)
    socket.onerror = () => resolve('error')
    setTimeout(() => resolve('timeout'), 10_000)
  })
  check(
    zeroAnswer.startsWith('message') || zeroAnswer.startsWith('close'),
    `the server forwards the /zero WebSocket to zero-cache, which answered (${zeroAnswer})`,
  )
}

let isPassed = false
try {
  await smoke()
  isPassed = true
} catch (error) {
  console.error(`[smoke] failed: ${error instanceof Error ? error.message : error}`)
} finally {
  tearDown()
}
const leftovers = leftoversOf()
if (leftovers.length > 0) console.error(`[smoke] ${deployment} left Docker objects behind: ${leftovers.join(', ')}`)
step(isPassed && leftovers.length === 0 ? 'passed' : 'failed')
process.exit(isPassed && leftovers.length === 0 ? 0 : 1)
