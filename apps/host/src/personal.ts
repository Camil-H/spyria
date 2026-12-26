import { inflateSync } from 'node:zlib'
import { containerHardening, type Docker, DockerError, type Mount } from './docker.ts'
import { harnessEnvironment, harnessesMountOf, harnessNames, installHarness, isHarnessInstalled } from './harnesses.ts'

const conversationId = '[0-9a-f-]{32,36}'
const conversationPath = `/api/conversations/${conversationId}`
const allowedRequests = [
  /^GET \/ready$/,
  /^POST \/api\/conversations$/,
  new RegExp(`^(GET|DELETE) ${conversationPath}$`),
  new RegExp(
    `^POST ${conversationPath}/(events|joins|attachments|attachment_pieces|interrupt|restart|switch_acp_model|questions/${conversationId})$`,
  ),
  new RegExp(`^WS /sockets/events/${conversationId}(\\?after=\\d+)?$`),
  /^GET \/api\/workspace\/(tree|file|media|chunk|changes|commits|status|checks)(\?[\w%=&.~+-]*)?$/,
  /^POST \/api\/workspace\/(bundle|fetch|merge|pushed|repository|screenshot|checks|download|forget)$/,
]
const downloadChunkBytes = 4 * 1024 * 1024
const secretOverlapBytes = 4096
const downloadChunkPath = /^\/api\/workspace\/chunk(\?|$)/
const wholeNumber = /^\d+$/
const tokenFormat = /sk-ant-(?:oat|ort)[\w-]*|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]+/g
const claudeTokenValue = /"(?:accessToken|refreshToken)"\s*:\s*"([^"]{8,})"/g
const minimumSecretLength = 8
const readerTarget = '/workspace/project'

type SignIn = { signedIn: boolean; secrets: unknown[] }
const credentialStores = {
  'claude-code': {
    target: '/home/spyria/.claude',
    file: '.credentials.json',
    login: ['claude-agent-acp', '--cli', 'auth', 'login', '--claudeai'],
    signInOf: (content: string): SignIn => ({
      signedIn: true,
      secrets: [...content.matchAll(claudeTokenValue)].map((match) => match[1]),
    }),
  },
  codex: {
    target: '/home/spyria/.codex',
    file: 'auth.json',
    login: ['codex-acp', 'cli', 'login', '--device-auth'],
    signInOf: (content: string): SignIn => {
      const { auth_mode, tokens, OPENAI_API_KEY } = JSON.parse(content)
      return {
        signedIn: auth_mode === 'chatgpt',
        secrets: [tokens?.id_token, tokens?.access_token, tokens?.refresh_token, OPENAI_API_KEY],
      }
    },
  },
}

export type CredentialsTool = keyof typeof credentialStores
export type CredentialsAction = 'login' | 'logout'
export type Credentials = { signedIn: string[]; secrets: string[]; credentialsChangedAt: Record<string, number> }
export const credentialsTools = Object.keys(credentialStores) as CredentialsTool[]
const readerNameOf = (prefix: string, tool: CredentialsTool) => `${prefix}cred-${tool}-reader`

const isOverlappingChunk = (path: string) => {
  const parameters = new URL(path, 'http://runtime').searchParams
  const [start, end] = [parameters.get('start') ?? '', parameters.get('end') ?? '']
  if (!wholeNumber.test(start) || !wholeNumber.test(end)) return false
  const [first, last] = [Number(start), Number(end)]
  if (first === 0) return last === downloadChunkBytes
  return (
    (first + secretOverlapBytes) % downloadChunkBytes === 0 && last === first + downloadChunkBytes + secretOverlapBytes
  )
}

export const isAllowedOnPersonalHost = (method: string, path: string) =>
  allowedRequests.some((pattern) => pattern.test(`${method} ${path}`)) &&
  (!downloadChunkPath.test(path) || isOverlappingChunk(path))

export const redacted = (text: string, secrets: readonly string[]) =>
  secrets.reduce((result, secret) => result.replaceAll(secret, '[redacted]'), text).replace(tokenFormat, '[redacted]')

const fileContentPath = /^\/api\/workspace\/(media|chunk)(\?|$)/

const decodedFileOf = (body: string) => {
  try {
    const { content } = JSON.parse(body) as { content?: unknown }
    return typeof content === 'string' ? Buffer.from(content, 'base64').toString('latin1') : ''
  } catch {
    return ''
  }
}

export const isFileHoldingSecret = (path: string, body: string, secrets: readonly string[]) => {
  if (!fileContentPath.test(path)) return false
  const decoded = decodedFileOf(body)
  return redacted(decoded, secrets) !== decoded
}

const redactionMark = '[redacted]'
const publicTokenPrefix = /^(?:sk-ant-(?:oat|ort|api)\d*-|sk-(?:proj-)?|rt_)/
const fragmentLength = minimumSecretLength
const fragmentsBySecrets = new WeakMap<readonly string[], Set<string>>()

const signingPartOf = (secret: string) => {
  const segments = secret.split('.')
  return segments.length === 3 ? (segments[2] ?? '') : secret.replace(publicTokenPrefix, '')
}

const fragmentsOf = (secrets: readonly string[]) => {
  const known = fragmentsBySecrets.get(secrets)
  if (known) return known
  const fragments = new Set<string>()
  for (const signingPart of secrets.map(signingPartOf))
    for (let start = 0; start + fragmentLength <= signingPart.length; start++)
      fragments.add(signingPart.slice(start, start + fragmentLength))
  fragmentsBySecrets.set(secrets, fragments)
  return fragments
}

const fragmentMaskOf = (text: string, fragments: Set<string>) => {
  const mask = new Uint8Array(text.length)
  if (fragments.size === 0) return mask
  for (let start = 0; start + fragmentLength <= text.length; start++)
    if (fragments.has(text.slice(start, start + fragmentLength))) mask.fill(1, start, start + fragmentLength)
  return mask
}

type StreamTail = { text: string; endsRedacted: boolean }
const noTail: StreamTail = { text: '', endsRedacted: false }
const maximumStreamTails = 1024

const continuedRedactionOf = (tail: StreamTail, value: string, fragments: Set<string>) => {
  const combined = tail.text + value
  const mask = fragmentMaskOf(combined, fragments)
  const parts: string[] = []
  let isRedacting = tail.endsRedacted
  for (let start = tail.text.length; start < combined.length; ) {
    const isMasked = mask[start] === 1
    let end = start
    while (end < combined.length && (mask[end] === 1) === isMasked) end++
    if (!isMasked) parts.push(combined.slice(start, end))
    else if (!isRedacting) parts.push(redactionMark)
    isRedacting = isMasked
    start = end
  }
  return {
    text: parts.join(''),
    tail: { text: combined.slice(-(fragmentLength - 1)), endsRedacted: isRedacting },
  }
}

const parsedJsonOf = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const channelOf = (message: unknown) => {
  const update = (message as { update?: { sessionUpdate?: unknown; toolCallId?: unknown } } | null)?.update
  return `${String(update?.sessionUpdate ?? '')}/${String(update?.toolCallId ?? '')}`
}

const mappedLeavesOf = (value: unknown, path: string, mapLeaf: (path: string, text: string) => string): unknown => {
  if (typeof value === 'string') return mapLeaf(path, value)
  if (Array.isArray(value)) return value.map((item, index) => mappedLeavesOf(item, `${path}/${index}`, mapLeaf))
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, mappedLeavesOf(item, `${path}/${key}`, mapLeaf)]),
  )
}

export const createStreamRedactor = (secrets: () => readonly string[]) => {
  const tails = new Map<string, StreamTail>()
  const remember = (channel: string, tail: StreamTail) => {
    tails.delete(channel)
    tails.set(channel, tail)
    const oldest = tails.keys().next().value
    if (tails.size > maximumStreamTails && oldest !== undefined) tails.delete(oldest)
  }
  return (data: string) => {
    const current = secrets()
    const fragments = fragmentsOf(current)
    let isChanged = false
    const continued = (channel: string, value: string) => {
      const redaction = continuedRedactionOf(tails.get(channel) ?? noTail, value, fragments)
      remember(channel, redaction.tail)
      if (redaction.text !== value) isChanged = true
      return redaction.text
    }
    const message = parsedJsonOf(data)
    if (message === undefined) return redacted(continued('', data), current)
    const leaves = mappedLeavesOf(message, channelOf(message), continued)
    return redacted(isChanged ? JSON.stringify(leaves) : data, current)
  }
}

const bundlePath = /^\/api\/workspace\/bundle$/
const maximumInflatedBundleBytes = 512 * 1024 * 1024
const offsetDeltaType = 6
const referenceDeltaType = 7
const packHeaderBytes = 12

export class UncheckableBundle extends Error {
  constructor() {
    super('refused: these commits could not be checked for a secret')
  }
}

const endOfVarintFrom = (pack: Buffer, offset: number) => {
  let end = offset
  while ((pack[end] ?? 0) & 0x80) end++
  return end + 1
}

const packOf = (bundle: Buffer) => {
  const headerEnd = bundle.indexOf('\n\n')
  if (headerEnd < 0) throw new UncheckableBundle()
  const header = bundle.toString('latin1', 0, headerEnd)
  const pack = bundle.subarray(headerEnd + 2)
  if (pack.length < packHeaderBytes || pack.toString('latin1', 0, 4) !== 'PACK') throw new UncheckableBundle()
  return { header, pack, objectIdBytes: /^-?[0-9a-f]{64} /m.test(header) ? 32 : 20 }
}

const inflatedAt = (pack: Buffer, offset: number, maximumBytes: number) => {
  try {
    return inflateSync(pack.subarray(offset), { info: true, maxOutputLength: maximumBytes }) as unknown as {
      buffer: Buffer
      engine: { bytesWritten: number }
    }
  } catch {
    throw new UncheckableBundle()
  }
}

function* bundleContentsOf(bundle: Buffer) {
  const { header, pack, objectIdBytes } = packOf(bundle)
  yield header
  let offset = packHeaderBytes
  let inflatedBytes = 0
  for (let remaining = pack.readUInt32BE(8); remaining > 0; remaining--) {
    const type = ((pack[offset] ?? 0) >> 4) & 7
    offset = endOfVarintFrom(pack, offset)
    if (type === offsetDeltaType) offset = endOfVarintFrom(pack, offset)
    if (type === referenceDeltaType) offset += objectIdBytes
    if (offset >= pack.length) throw new UncheckableBundle()
    const { buffer, engine } = inflatedAt(pack, offset, maximumInflatedBundleBytes - inflatedBytes)
    inflatedBytes += buffer.length
    offset += engine.bytesWritten
    yield buffer.toString('latin1')
  }
}

const bundleBytesOf = (body: string) => {
  const { bundle } = (parsedJsonOf(body) ?? {}) as { bundle?: unknown }
  return typeof bundle === 'string' ? Buffer.from(bundle, 'base64') : Buffer.alloc(0)
}

export const isBundleHoldingSecret = (path: string, body: string, secrets: readonly string[]) => {
  if (!bundlePath.test(path)) return false
  const bundle = bundleBytesOf(body)
  if (bundle.length === 0) return false
  const fragments = fragmentsOf(secrets)
  for (const content of bundleContentsOf(bundle))
    if (secrets.some((secret) => content.includes(secret)) || fragmentMaskOf(content, fragments).includes(1))
      return true
  return false
}

const credentialsMountOf = (prefix: string, tool: CredentialsTool, target = credentialStores[tool].target): Mount => ({
  Type: 'volume',
  Source: `${prefix}cred-${tool}`,
  Target: target,
})

export const credentialsMountsOf = (prefix: string) => credentialsTools.map((tool) => credentialsMountOf(prefix, tool))

export const credentialsReaderBodyOf = (prefix: string, image: string, tool: CredentialsTool) => ({
  Image: image,
  User: '10001:10001',
  NetworkDisabled: true,
  Labels: { 'spyria.managed': '1' },
  HostConfig: { ...containerHardening, NetworkMode: 'none', Mounts: [credentialsMountOf(prefix, tool, readerTarget)] },
})

const credentialsCommandOf = (tool: CredentialsTool, action: CredentialsAction) => {
  const { login, target, file } = credentialStores[tool]
  return action === 'login' ? login : ['rm', '-f', `${target}/${file}`]
}

export const credentialsContainerBodyOf = (
  prefix: string,
  image: string,
  tool: CredentialsTool,
  action: CredentialsAction,
) => {
  const isLogin = action === 'login'
  return {
    Image: image,
    User: '10001:10001',
    Entrypoint: credentialsCommandOf(tool, action),
    ...(isLogin && { Env: harnessEnvironment }),
    Tty: isLogin,
    OpenStdin: isLogin,
    StdinOnce: isLogin,
    AttachStdin: isLogin,
    AttachStdout: true,
    AttachStderr: true,
    Labels: { 'spyria.managed': '1' },
    HostConfig: {
      ...containerHardening,
      NetworkMode: isLogin ? 'bridge' : 'none',
      AutoRemove: isLogin,
      Tmpfs: { '/home/spyria': 'uid=10001,gid=10001,mode=0700', '/tmp': '' },
      Mounts: [credentialsMountOf(prefix, tool), ...(isLogin ? [harnessesMountOf(prefix)] : [])],
    },
  }
}

const isMissing = (error: unknown) => error instanceof DockerError && error.status === 404

const ensureCredentialsReader = async (docker: Docker, prefix: string, image: string, tool: CredentialsTool) => {
  const name = readerNameOf(prefix, tool)
  const reader = await docker<{ Config?: { Image?: string } }>('GET', `/containers/${name}/json`).catch((error) => {
    if (!isMissing(error)) throw error
  })
  if (reader?.Config?.Image === image) return
  if (reader) await docker('DELETE', `/containers/${name}?force=true`)
  await docker('POST', `/containers/create?name=${name}`, credentialsReaderBodyOf(prefix, image, tool)).catch(
    (error) => {
      if (!(error instanceof DockerError && error.status === 409)) throw error
    },
  )
}

export const ensureCredentialsReaders = async (docker: Docker, prefix: string, image: string) => {
  for (const tool of credentialsTools) await ensureCredentialsReader(docker, prefix, image, tool)
}

const readSignIn = async (docker: Docker, prefix: string, tool: CredentialsTool) => {
  const { file, signInOf } = credentialStores[tool]
  const archive = await docker<string>(
    'GET',
    `/containers/${readerNameOf(prefix, tool)}/archive?path=${readerTarget}/${file}`,
  ).catch((error) => {
    if (!isMissing(error)) throw error
  })
  return archive
    ? {
        ...signInOf(archive.slice(512, 512 + Number.parseInt(archive.slice(124, 136), 8))),
        changedAt: Number.parseInt(archive.slice(136, 148), 8),
      }
    : undefined
}

export const readCredentials = async (docker: Docker, prefix: string): Promise<Credentials> => {
  const signIns = await Promise.all(credentialsTools.map((tool) => readSignIn(docker, prefix, tool)))
  return {
    signedIn: credentialsTools.filter((_, index) => signIns[index]?.signedIn),
    credentialsChangedAt: Object.fromEntries(
      credentialsTools.flatMap((tool, index) => {
        const changedAt = signIns[index]?.changedAt
        return changedAt === undefined ? [] : [[tool, changedAt]]
      }),
    ),
    secrets: signIns
      .flatMap((signIn) => signIn?.secrets ?? [])
      .filter((secret): secret is string => typeof secret === 'string' && secret.length >= minimumSecretLength),
  }
}

const attachTerminal = (socketPath: string, container: string) => {
  const attached = Promise.withResolvers<void>()
  const closed = Promise.withResolvers<void>()
  let isUpgraded = false
  let header = Buffer.alloc(0)
  void Bun.connect({
    unix: socketPath,
    socket: {
      open: (socket) => {
        socket.write(
          `POST /containers/${container}/attach?stream=1&stdin=1&stdout=1&stderr=1 HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n`,
        )
      },
      data: (socket, chunk) => {
        if (isUpgraded) return void process.stdout.write(chunk)
        header = Buffer.concat([header, chunk])
        const headerEnd = header.indexOf('\r\n\r\n')
        if (headerEnd < 0) return
        if (!header.toString('latin1', 0, headerEnd).startsWith('HTTP/1.1 101'))
          return attached.reject(new Error(`Docker refused to attach: ${header.toString().split('\r\n')[0]}`))
        isUpgraded = true
        process.stdout.write(header.subarray(headerEnd + 4))
        process.stdin.setRawMode(true)
        process.stdin.on('data', (data) => socket.write(data))
        attached.resolve()
      },
      close: () => closed.resolve(),
      error: (_, error) => attached.reject(error),
    },
  }).catch(attached.reject)
  return attached.promise.then(() => ({ closed: closed.promise }))
}

const readerWaitMilliseconds = 15 * 60 * 1000
const readerPollMilliseconds = 2000

const readerOnceConnected = async (docker: Docker, readerName: string) => {
  const deadline = Date.now() + readerWaitMilliseconds
  for (let attempt = 0; ; attempt++) {
    const reader = await docker<{ Config: { Image: string } }>('GET', `/containers/${readerName}/json`).catch(
      (error) => {
        if (!isMissing(error)) throw error
      },
    )
    if (reader) return reader
    if (Date.now() > deadline)
      throw new Error('spyria-host did not connect to Spyria: check its logs with docker logs spyria-host')
    if (attempt === 0) console.log('Waiting for spyria-host to connect to Spyria…')
    await Bun.sleep(readerPollMilliseconds)
  }
}

export const runCredentialsCommand = async (
  docker: Docker,
  {
    socketPath,
    prefix,
    tool,
    action,
  }: { socketPath: string; prefix: string; tool: CredentialsTool; action: CredentialsAction },
) => {
  const reader = await readerOnceConnected(docker, readerNameOf(prefix, tool))
  const name = `${prefix}cred-${tool}-${action}`
  await docker('DELETE', `/containers/${name}?force=true`).catch((error) => {
    if (!isMissing(error)) throw error
  })
  await docker(
    'POST',
    `/containers/create?name=${name}`,
    credentialsContainerBodyOf(prefix, reader.Config.Image, tool, action),
  )
  if (action === 'logout') {
    await docker('POST', `/containers/${name}/start`)
    await docker('POST', `/containers/${name}/wait`)
    return void (await docker('DELETE', `/containers/${name}`))
  }
  if (!(await isHarnessInstalled(docker, name, tool))) {
    console.log(`Installing ${harnessNames[tool]}…`)
    await installHarness(docker, prefix, reader.Config.Image, tool)
  }
  const terminal = await attachTerminal(socketPath, name)
  await docker('POST', `/containers/${name}/start`)
  await docker('POST', `/containers/${name}/resize?h=${process.stdout.rows}&w=${process.stdout.columns}`).catch(
    () => {},
  )
  await terminal.closed
  process.stdin.setRawMode(false)
  process.stdin.pause()
}
