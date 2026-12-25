import { afterAll, expect, setDefaultTimeout, test } from 'bun:test'
import { attachToBrowser, browserContainerOf, profileVolumeOf, tarFileContentOf } from './browsers.ts'
import { createCommandRunner } from './commands.ts'
import { createDocker, createDockerReader } from './docker.ts'
import { waitFor } from './testing.ts'

setDefaultTimeout(300_000)
const jpegSizeOf = (base64: string) => {
  const bytes = Buffer.from(base64, 'base64')
  const isFrameHeader = (marker: number) => marker >= 0xc0 && marker <= 0xc3
  for (let offset = 2; offset + 9 < bytes.length; offset += 2 + bytes.readUInt16BE(offset + 2))
    if (isFrameHeader(bytes[offset + 1] ?? 0))
      return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) }
  return undefined
}
const failureOf = (promise: Promise<unknown>) =>
  promise.then(
    () => 'no failure',
    (error: Error) => error.message,
  )
const dockerCli = (...args: string[]) => Bun.spawnSync(['docker', ...args], { stderr: 'pipe' })
const dockerText = (...args: string[]) =>
  dockerCli(...args)
    .stdout.toString()
    .trim()
const image =
  process.env.SPYRIA_AGENT_IMAGE ||
  (
    await Bun.file(new URL('../../agent/image-id', import.meta.url))
      .text()
      .catch(() => '')
  ).trim()
if (!image || dockerCli('image', 'inspect', image).exitCode !== 0)
  throw new Error('Spyria image missing: run bun run agent:build')

const socketPath = process.env.DOCKER_SOCKET ?? '/var/run/docker.sock'
const prefix = `spyria-test-${crypto.randomUUID().slice(0, 8)}-`
const runtimeId = 'browser-runtime'
const browserKey = 'b'.repeat(32)
const runtimeName = `${prefix}rt-${runtimeId}`
const browserName = browserContainerOf(runtimeName, browserKey)
const runner = createCommandRunner({ docker: createDocker(socketPath, 120_000), prefix })
afterAll(async () => {
  await runner.run({ op: 'remove', runtimeId }).catch(() => {})
})

const settings = {
  blockInternalNetworks: true,
  allowedInternalAddresses: [],
  allowedSites: [],
  blockedSites: ['blocked.example.com'],
  downloads: true,
  uploads: true,
}
const browserSession = async () => {
  const lines: Record<string, unknown>[] = []
  const stream = await attachToBrowser(socketPath, browserName, {
    onLine: (line) => lines.push(JSON.parse(line)),
    onClose: () => {},
  })
  let nextId = 1
  const answerOf = async (command: object) => {
    const id = nextId++
    stream.send(JSON.stringify({ ...command, id }))
    await waitFor(() => lines.some((line) => line.id === id))
    const answer = lines.find((line) => line.id === id)
    return answer?.error === undefined ? { result: answer?.result } : { error: answer.error }
  }
  return { lines, stream, answerOf }
}

test("a member's browser runs the runtime image beside the runtime, reaches the runtime's own server as localhost, refuses internal networks and blocked sites, streams frames at twice the density to a high-density screen, hands a large download over as a file the host reads back whole, and leaves the runtime no way into its display, processes or a debugging port", async () => {
  await runner.run({ op: 'create', runtimeId, image, apiKey: 'k'.repeat(32) })
  await runner.run({ op: 'start', runtimeId })
  await runner.run({ op: 'browser_start', runtimeId, browserKey })
  expect(dockerText('inspect', '-f', '{{.HostConfig.NetworkMode}}', browserName)).toBe(
    `container:${dockerText('inspect', '-f', '{{.Id}}', runtimeName)}`,
  )

  const { lines, stream, answerOf } = await browserSession()
  stream.send(JSON.stringify({ type: 'settings', settings }))
  for (const deadline = Date.now() + 60_000; !lines.some((line) => line.type === 'ready'); ) {
    if (Date.now() > deadline) throw new Error(`The browser never got ready: ${JSON.stringify(lines)}`)
    await Bun.sleep(100)
  }

  let opened = await answerOf({ command: 'open', url: 'http://localhost:8000/ready' })
  for (const deadline = Date.now() + 30_000; 'error' in opened && Date.now() < deadline; await Bun.sleep(500))
    opened = await answerOf({ command: 'open', url: 'http://localhost:8000/ready' })
  expect(opened).toEqual({ result: expect.stringContaining('(http://localhost:8000/ready)') })
  expect(lines).toContainEqual({ type: 'visited', url: 'http://localhost:8000/ready' })
  expect(await answerOf({ command: 'evaluate', expression: 'navigator.userAgent.includes("Headless")' })).toEqual({
    result: 'false',
  })
  expect(await answerOf({ command: 'open', url: 'http://169.254.169.254/latest/meta-data' })).toEqual({
    error: '169.254.169.254 is on an internal network your workspace blocks',
  })
  expect(await answerOf({ command: 'open', url: 'https://blocked.example.com/' })).toEqual({
    error: 'blocked.example.com is a site your workspace blocks',
  })
  stream.send(JSON.stringify({ type: 'watch' }))
  await waitFor(() => lines.some((line) => line.type === 'frame'))
  const panel = { width: 362, height: 800 }
  stream.send(JSON.stringify({ type: 'resize', ...panel, scale: 2 }))
  const isPanelFrame = (line: Record<string, unknown>) => line.type === 'frame' && line.width === panel.width
  for (const deadline = Date.now() + 30_000; !lines.some(isPanelFrame); await Bun.sleep(100))
    if (Date.now() > deadline) throw new Error(`No frame at the panel size: ${JSON.stringify(lines.slice(-3))}`)
  expect(jpegSizeOf(String(lines.find(isPanelFrame)?.data))).toEqual({
    width: panel.width * 2,
    height: panel.height * 2,
  })

  const downloadBytes = 40 * 1024 * 1024
  await answerOf({
    command: 'evaluate',
    expression: `(() => { const link = document.createElement('a'); link.download = 'big.bin'; link.href = URL.createObjectURL(new Blob([new Uint8Array(${downloadBytes}).fill(7)])); document.body.append(link); link.click(); return true })()`,
  })
  for (const deadline = Date.now() + 60_000; !lines.some((line) => line.type === 'download'); await Bun.sleep(100))
    if (Date.now() > deadline) throw new Error(`No download: ${JSON.stringify(lines.slice(-5))}`)
  const download = lines.find((line) => line.type === 'download')
  expect(download).toEqual({
    type: 'download',
    file: expect.stringMatching(/^[a-f0-9]{32}$/),
    name: 'big.bin',
    size: downloadBytes,
  })
  const readDocker = createDockerReader(socketPath)
  const filePath = await runner.browserFilePathOf(runtimeId, browserKey, String(download?.file))
  let downloaded = 0
  let isEachByteSeven = true
  for await (const chunk of tarFileContentOf(await readDocker(filePath, AbortSignal.timeout(60_000)))) {
    downloaded += chunk.length
    isEachByteSeven &&= chunk.every((byte) => byte === 7)
  }
  expect({ downloaded, isEachByteSeven }).toEqual({ downloaded: downloadBytes, isEachByteSeven: true })
  stream.send(JSON.stringify({ type: 'file_read', file: download?.file }))
  const isRemoved = () =>
    readDocker(filePath, AbortSignal.timeout(5000)).then(
      () => false,
      () => true,
    )
  for (const deadline = Date.now() + 10_000; !(await isRemoved()) && Date.now() < deadline; ) await Bun.sleep(100)
  expect(await failureOf(readDocker(filePath, AbortSignal.timeout(5000)))).toContain('failed with 404')

  const inRuntime = (command: string) => dockerText('exec', runtimeName, 'sh', '-c', command)
  const unixSocketPaths = inRuntime('cat /proc/net/unix')
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(/\s+/)[7] ?? '')
  expect(unixSocketPaths.some((path) => path.startsWith('/tmp/.X11-unix/'))).toBe(true)
  expect(unixSocketPaths.filter((path) => path.startsWith('@') && /X11|chrom/i.test(path))).toEqual([])
  expect(inRuntime('test -S /tmp/.X11-unix/X99 && echo reachable || echo unreachable')).toBe('unreachable')
  expect(inRuntime('cat /proc/[0-9]*/cmdline 2>/dev/null | tr "\\0" " "')).not.toContain('chrom')
  const listeners = inRuntime('awk \'FNR > 1 && $4 == "0A" { print $2 }\' /proc/net/tcp /proc/net/tcp6').split('\n')
  const spyriaAgentPort = ':1F40'
  const dockerEmbeddedResolver = '0B00007F:'
  const ipv4Loopback = '0100007F:'
  expect(listeners.some((listener) => listener.endsWith(spyriaAgentPort))).toBe(true)
  const browserListeners = listeners.filter(
    (listener) => !listener.endsWith(spyriaAgentPort) && !listener.startsWith(dockerEmbeddedResolver),
  )
  expect(browserListeners).toHaveLength(1)
  expect(browserListeners[0]?.startsWith(ipv4Loopback)).toBe(true)
  expect(inRuntime('ls /var/lib/spyria/browser 2>&1 || true')).not.toContain('profile')
  stream.close()

  await runner.run({ op: 'browser_stop', runtimeId, browserKey })
  expect(dockerText('inspect', '-f', '{{.State.Running}}', browserName)).toBe('false')
  await runner.run({ op: 'stop', runtimeId })
  expect(dockerCli('inspect', browserName).exitCode).not.toBe(0)
  expect(dockerCli('volume', 'inspect', profileVolumeOf(browserName)).exitCode).not.toBe(0)
})
