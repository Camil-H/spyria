import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { attachToBrowser, type BrowserStreamListener, tarFileContentOf } from './browsers.ts'
import { createCommandRunner, gatewayRelayAlias, parseCommand } from './commands.ts'
import { createDocker, createDockerReader } from './docker.ts'
import { harnessNames } from './harnesses.ts'
import { createModelRelay } from './model-relay.ts'
import {
  type Credentials,
  type CredentialsAction,
  type CredentialsTool,
  credentialsTools,
  readCredentials,
  redacted,
  runCredentialsCommand,
} from './personal.ts'
import { hostVersion, hostProtocolVersion as protocolVersion } from './protocol.ts'
import { proxyOf, takeProxySettings, webSocketThrough } from './proxy.ts'
import { createRelay, type Frame, failureOf, frameTextOf, messageOf } from './relay.ts'
import { readSecretFiles } from './secret-files.ts'
import { HostUpdateRefused, pullerOf, removeReplacedContainer, replaceContainer } from './self-update.ts'
import { freeMemoryBytes, systemOf } from './system.ts'
import { contextOf, log, startTelemetry, withSpan } from './telemetry.ts'

readSecretFiles(process.env)
const proxySettings = takeProxySettings(process.env)
const givenArguments = process.argv.slice(2)
const isPersonal = givenArguments.includes('--personal')
const [claimUrlArgument] = givenArguments.filter((argument) => argument !== '--personal')
const dockerSocket = process.env.DOCKER_SOCKET ?? '/var/run/docker.sock'
const deployment = process.env.SPYRIA_DEPLOYMENT || 'spyria'
const prefix = `${deployment}-`
const publishedImages = process.env.SPYRIA_IMAGES || undefined
const docker = createDocker(dockerSocket)
const readDocker = createDockerReader(dockerSocket)
const signInsChangedSignal = 'SIGUSR2'
const containerHostPid = 1
const tellRunningHostSignInsChanged = () => {
  try {
    const hostArguments = readFileSync(`/proc/${containerHostPid}/cmdline`, 'utf8').split('\0')
    if (process.pid !== containerHostPid && hostArguments.includes('--personal'))
      process.kill(containerHostPid, signInsChangedSignal)
  } catch {
    return
  }
}
if (claimUrlArgument === 'health') {
  const relayUrl = `http://127.0.0.1:${process.env.SPYRIA_HOST_GATEWAY_PORT ?? 4000}/`
  const isRelayUp = await fetch(relayUrl).then(Boolean, () => false)
  process.exit(isRelayUp ? 0 : 1)
}
if (claimUrlArgument === 'login' || claimUrlArgument === 'logout') {
  const action: CredentialsAction = claimUrlArgument
  const tool = givenArguments[1] as CredentialsTool
  if (!credentialsTools.includes(tool)) {
    console.error(`Usage: spyria-host ${action} ${credentialsTools.join('|')}`)
    process.exit(2)
  }
  if (action === 'login' && !process.stdin.isTTY) {
    console.error(`Run it in a terminal: docker exec -it ${deployment}-host spyria-host login ${tool}`)
    process.exit(2)
  }
  await runCredentialsCommand(docker, { socketPath: dockerSocket, prefix, tool, action }).catch((error) => {
    console.error(messageOf(error))
    process.exit(1)
  })
  const { signedIn } = await readCredentials(docker, prefix)
  console.log(`${signedIn.includes(tool) ? 'Signed in' : 'Not signed in'} to ${harnessNames[tool]}`)
  tellRunningHostSignInsChanged()
  process.exit(0)
}
const givenClaimUrl = claimUrlArgument || process.env.SPYRIA_HOST_CLAIM_URL
if (!givenClaimUrl) {
  console.error(
    `Usage: spyria-host [--personal] <https://spyria.example.com/h/CODE> (the origin alone once paired, or in SPYRIA_HOST_CLAIM_URL), or spyria-host login|logout ${credentialsTools.join('|')}`,
  )
  process.exit(2)
}
const telemetry = startTelemetry()
const claimUrl = new URL(givenClaimUrl)
const claimCode = claimUrl.pathname.match(/\/h\/([A-Za-z0-9]+)$/)?.[1]
const socketUrl = new URL('/host', claimUrl)
socketUrl.protocol = claimUrl.protocol === 'https:' ? 'wss:' : 'ws:'
const stateDirectory = process.env.SPYRIA_HOST_STATE_DIR ?? '/state'
const tokenPath = join(stateDirectory, 'token')
const isInContainer = existsSync('/.dockerenv')
const runner = createCommandRunner({
  docker,
  prefix,
  selfContainerId: isInContainer ? hostname() : undefined,
  personal: isPersonal,
  freeMemoryBytes: () => freeMemoryBytes(memorySource),
})
class SignInsNeverRead extends Error {
  constructor() {
    super('The sign-ins were never read, so their secrets cannot be redacted yet')
  }
}
let lastReadCredentials: Credentials | undefined
const credentialsRead = async () => {
  lastReadCredentials = await readCredentials(docker, prefix).catch((error) => {
    log.error({ event: 'host.sign_ins_unreadable', body: 'Reading the sign-ins failed', error })
    return lastReadCredentials
  })
  if (!lastReadCredentials) throw new SignInsNeverRead()
  return lastReadCredentials
}
const secrets = () => lastReadCredentials?.secrets ?? []
const declaration = async () => {
  if (!isPersonal) return { personal: false }
  const credentials = await credentialsRead()
  return { personal: true, signedIn: credentials.signedIn, credentialsChangedAt: credentials.credentialsChangedAt }
}
let sendToSpyria = (_frame: Frame) => false
let sendSignInsNow: () => Promise<unknown> = declaration
const modelRelay = createModelRelay({
  send: (frame) => sendToSpyria(frame),
  redact: isPersonal ? (text) => redacted(text, secrets()) : undefined,
})
const modelRelayServer = Bun.serve({
  port: Number(process.env.SPYRIA_HOST_GATEWAY_PORT ?? (isInContainer ? 4000 : 0)),
  hostname: '0.0.0.0',
  idleTimeout: 0,
  fetch: modelRelay.fetch,
})
const gatewayUrl = `http://${isInContainer ? gatewayRelayAlias : 'host.docker.internal'}:${modelRelayServer.port}/v1`
const heartbeatMilliseconds = Number(process.env.SPYRIA_HOST_HEARTBEAT_MS ?? 30_000)
const maximumBufferedBytes = 16 * 1024 * 1024
const firstReconnectDelayMilliseconds = Number(process.env.SPYRIA_HOST_RECONNECT_MS ?? 1000)
const maximumReconnectDelayMilliseconds = 30_000
const browserIdleMilliseconds = 10 * 60_000
const browserSweepMilliseconds = 60_000
const attachedBrowsers = new Map<string, Set<symbol>>()
const openBrowser = async (runtimeId: string, browserKey: string, listener: BrowserStreamListener) => {
  const name = await runner.browserNameOf(runtimeId, browserKey)
  const attachment = Symbol(name)
  let isClosed = false
  const stream = await attachToBrowser(dockerSocket, name, {
    onLine: listener.onLine,
    onClose: () => {
      isClosed = true
      attachedBrowsers.get(name)?.delete(attachment)
      listener.onClose()
    },
  })
  if (!isClosed) attachedBrowsers.set(name, (attachedBrowsers.get(name) ?? new Set()).add(attachment))
  return stream
}
setInterval(
  () =>
    void runner
      .removeExpiredBrowsers()
      .then(() =>
        runner.stopUnattachedBrowsers((name) => (attachedBrowsers.get(name)?.size ?? 0) > 0, browserIdleMilliseconds),
      )
      .catch((error) =>
        log.warn({ event: 'host.browser_sweep_failed', body: 'Stopping browsers nobody uses failed', error }),
      ),
  browserSweepMilliseconds,
)
const relayedFrameTypes = ['http', 'http_body', 'http_end', 'ws_connect', 'ws_msg', 'ws_ack', 'ws_close']
let reconnectDelayMilliseconds = firstReconnectDelayMilliseconds

try {
  mkdirSync(stateDirectory, { recursive: true })
  accessSync(stateDirectory, constants.W_OK)
} catch {
  log.error({
    event: 'host.state_not_writable',
    body: 'The state directory is not writable, so the host token could not be kept',
    attributes: { 'host.state_directory': stateDirectory },
  })
  await telemetry.shutdown()
  process.exit(1)
}

let isTokenRefused = false
const storedToken = () => (existsSync(tokenPath) ? readFileSync(tokenPath, 'utf8').trim() : undefined)
const isRefusal = (closeCode: number) => closeCode >= 4000 && closeCode < 4100
const logHelloFailure = (error: unknown) =>
  log.error({ event: 'host.hello_failed', body: 'Saying hello to Spyria failed', error })
const ownContainer = `${prefix}host`
const memorySource = { docker, ownContainer }
const stopRestarting = async () => {
  const container = await docker<{ Config?: { Hostname?: string } }>('GET', `/containers/${ownContainer}/json`).catch(
    () => undefined,
  )
  if (container?.Config?.Hostname === hostname())
    await docker('POST', `/containers/${ownContainer}/update`, { RestartPolicy: { Name: 'no' } })
}
const exitForGood = () =>
  void stopRestarting()
    .catch((error) =>
      log.warn({ event: 'host.restart_not_stopped', body: 'Turning off the restart of this host failed', error }),
    )
    .then(() => telemetry.shutdown())
    .finally(() => process.exit(1))
const runtimesLeftByRemoval = new Map([
  [
    'host_removed',
    {
      leave: runner.stopRuntimes,
      event: 'host.runtimes_stopped',
      body: 'This host was removed, so its runtimes were stopped and their files kept',
    },
  ],
  [
    'host_removed_with_runtimes',
    {
      leave: runner.removeRuntimes,
      event: 'host.runtimes_removed',
      body: 'This host was removed with its runtimes, so they were deleted with their files',
    },
  ],
])
const leaveRuntimesAfter = async (refusalCode: string | undefined) => {
  const removal = runtimesLeftByRemoval.get(refusalCode ?? '')
  if (!removal) return
  try {
    log.info({ event: removal.event, body: removal.body, attributes: { 'host.runtimes': await removal.leave() } })
  } catch (error) {
    log.error({ event: 'host.runtimes_not_left', body: 'Stopping or deleting the runtimes of this host failed', error })
  }
}
const handOverMilliseconds = 5 * 60_000
let isUpdating = false
let isHandingOver = false
const rollBackUpdate = async (rollBack: () => Promise<void>) => {
  try {
    await rollBack()
    isHandingOver = false
    log.warn({
      event: 'host.update_rolled_back',
      body: 'The updated host never connected, so this host took its place back',
    })
  } catch (error) {
    log.error({ event: 'host.update_rollback_failed', body: 'Taking the place of the updated host back failed', error })
  }
}
const updateHost = async (version: string) => {
  if (isUpdating || isHandingOver) throw new HostUpdateRefused('This host is already updating')
  isUpdating = true
  log.info({ event: 'host.update_started', body: 'Updating this host', attributes: { 'host.version': version } })
  try {
    const replacement = await replaceContainer({
      docker,
      containerName: ownContainer,
      images: publishedImages,
      version,
      runningVersion: hostVersion,
      ownHostname: hostname(),
      pull: pullerOf(docker),
    })
    if (!replacement) return
    isHandingOver = true
    setTimeout(() => void rollBackUpdate(replacement.rollBack), handOverMilliseconds)
  } catch (error) {
    log.error({ event: 'host.update_failed', body: 'Updating this host failed', error })
    throw error
  } finally {
    isUpdating = false
  }
}
const removeContainerReplacedByThisHost = () => {
  if (!isInContainer) return
  removeReplacedContainer(docker, ownContainer, hostname()).then(
    (isRemoved) =>
      isRemoved &&
      log.info({ event: 'host.replaced_container_removed', body: 'Removed the container this host replaced' }),
    (error) =>
      log.warn({
        event: 'host.replaced_container_not_removed',
        body: 'Removing the container this host replaced failed',
        error,
      }),
  )
}
const handOverAndExit = () => {
  log.info({ event: 'host.handed_over', body: 'The updated host took over, so this host stops' })
  void telemetry.shutdown().finally(() => process.exit(0))
}
type Carrier = Record<string, unknown>

const connect = () => {
  const socket = webSocketThrough(proxyOf(socketUrl, proxySettings), socketUrl)
  const send = (frame: Frame) => {
    const text = frameTextOf(frame)
    if (text) socket.send(text)
    else
      log.warn({
        event: 'host.frame_too_large',
        body: 'A frame too large to relay was dropped',
        attributes: { 'host.frame_type': frame.type },
      })
    return text !== undefined
  }
  const relay = createRelay({
    addressOf: runner.originOf,
    send,
    isBackedUp: () => socket.bufferedAmount > maximumBufferedBytes,
    personal: isPersonal ? { secrets } : undefined,
    openBrowser,
    readBrowserFile: async (runtimeId, browserKey, fileId, signal) =>
      tarFileContentOf(await readDocker(await runner.browserFilePathOf(runtimeId, browserKey, fileId), signal)),
  })
  const failHello = (error: unknown) => {
    logHelloFailure(error)
    socket.close()
  }
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined
  const sendHeartbeat = async () => {
    const { signedIn, credentialsChangedAt } = await declaration()
    send({
      type: 'heartbeat',
      memoryFreeBytes: await freeMemoryBytes(memorySource),
      running: await runner.runningCount(),
      signedIn,
      credentialsChangedAt,
    })
  }
  const hello = async (token: string) => {
    const system = await systemOf(memorySource)
    const declared = await declaration()
    if (socket.readyState !== WebSocket.OPEN) return
    send({
      type: 'hello',
      token,
      gatewayUrl,
      system,
      hostVersion,
      protocolVersion,
      heartbeatMilliseconds,
      ...declared,
    })
    sendToSpyria = (frame) => socket.readyState === WebSocket.OPEN && send(frame)
    reconnectDelayMilliseconds = firstReconnectDelayMilliseconds
    heartbeatTimer = setInterval(() => sendHeartbeat().catch(() => {}), heartbeatMilliseconds)
    sendSignInsNow = sendHeartbeat
    log.info({ event: 'host.connected', body: 'Connected to Spyria', attributes: { 'server.address': socketUrl.host } })
    removeContainerReplacedByThisHost()
  }
  const runCommand = (frame: { id?: unknown; op?: unknown; args?: unknown; runtimeId?: unknown } & Carrier) => {
    const startedAt = performance.now()
    const attributes = {
      'host.command': String(frame.op),
      'runtime.id': typeof frame.runtimeId === 'string' ? frame.runtimeId : undefined,
    }
    return withSpan(
      `host command ${String(frame.op)}`,
      {},
      async () => {
        try {
          const command = parseCommand(frame.op, frame.args, publishedImages)
          const data = command.op === 'update_host' ? await updateHost(command.version) : await runner.run(command)
          send({ type: 'res', id: frame.id, data: data ?? null })
          log.info({
            event: 'host.command',
            body: 'Host command done',
            attributes: { ...attributes, duration_ms: Math.round(performance.now() - startedAt) },
          })
        } catch (error) {
          log.error({ event: 'host.command', body: 'Host command failed', attributes, error })
          send({ type: 'res', id: frame.id, ...failureOf(error) })
        }
      },
      contextOf(frame),
    )
  }
  socket.onopen = () => {
    const token = storedToken()
    if (token && !isTokenRefused) return void hello(token).catch(failHello)
    if (claimCode) return send({ type: 'claim', code: claimCode })
    log.error({ event: 'host.unpaired', body: 'No stored token and no code in the URL' })
    exitForGood()
  }
  let refusedReason: string | undefined
  let refusedCode: string | undefined
  socket.onmessage = (message) => {
    const frame = JSON.parse(String(message.data))
    if (frame.type === 'ping') return send({ type: 'pong' })
    if (frame.type === 'refused') {
      refusedReason = String(frame.reason)
      refusedCode = typeof frame.code === 'string' ? frame.code : undefined
      return
    }
    if (frame.type === 'token') {
      writeFileSync(tokenPath, frame.token, { mode: 0o600 })
      isTokenRefused = false
      return void hello(frame.token).catch(failHello)
    }
    if (frame.type === 'cmd') return void runCommand(frame)
    if (relayedFrameTypes.includes(frame.type)) return void relay.handle(frame)
    if (frame.type.startsWith('gw_')) return modelRelay.handle(frame)
    log.warn({
      event: 'host.frame_refused',
      body: 'Refused a frame',
      attributes: { 'host.frame_type': String(frame.type) },
    })
  }
  socket.onclose = (event) => {
    if (isHandingOver) return handOverAndExit()
    clearInterval(heartbeatTimer)
    relay.closeAll()
    sendToSpyria = () => false
    sendSignInsNow = declaration
    modelRelay.closeAll()
    const reason = refusedReason ?? event.reason
    if (isRefusal(event.code))
      return void leaveRuntimesAfter(refusedCode).then(() => {
        if (storedToken() && claimCode && !isTokenRefused) {
          log.warn({
            event: 'host.token_refused',
            body: 'The host token was refused, pairing again with the code in the URL',
            attributes: { 'host.close_reason': reason },
          })
          isTokenRefused = true
          return connect()
        }
        log.error({
          event: 'host.refused',
          body: 'Spyria refused this host',
          attributes: { 'host.close_reason': reason },
        })
        exitForGood()
      })
    log.warn({
      event: 'host.disconnected',
      body: 'Disconnected from Spyria, reconnecting',
      attributes: { 'host.close_code': event.code },
    })
    setTimeout(connect, reconnectDelayMilliseconds * (0.5 + Math.random()))
    reconnectDelayMilliseconds = Math.min(reconnectDelayMilliseconds * 2, maximumReconnectDelayMilliseconds)
  }
}

for (const signal of ['SIGTERM', 'SIGINT'])
  process.on(signal, () => void telemetry.shutdown().finally(() => process.exit(0)))
if (isPersonal) process.on(signInsChangedSignal, () => void sendSignInsNow().catch(() => {}))
connect()
