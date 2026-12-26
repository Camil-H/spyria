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
const subscriptionTokenFormat = /sk-ant-(?:oat|ort)[\w-]*/g
const jwtStart = 'eyJ'
const minimumJwtSegmentLength = 10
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

type WordRun = { start: number; end: number }

const isWordCode = (code: number) =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 45

const endOfWordRun = (text: string, start: number) => {
  let end = start
  while (end < text.length && isWordCode(text.charCodeAt(end))) end++
  return end
}

const jwtSpansOf = (text: string) => {
  const spans: WordRun[] = []
  let searchedJwtStart: number | undefined
  for (let headerStart = 0; headerStart < text.length; ) {
    const headerEnd = endOfWordRun(text, headerStart)
    if (headerEnd === headerStart) {
      headerStart++
      continue
    }
    const payloadEnd = text[headerEnd] === '.' ? endOfWordRun(text, headerEnd + 1) : headerEnd
    const signatureEnd = text[payloadEnd] === '.' ? endOfWordRun(text, payloadEnd + 1) : payloadEnd
    const isJwtShape = payloadEnd - headerEnd - 1 >= minimumJwtSegmentLength && signatureEnd > payloadEnd + 1
    if (isJwtShape && (searchedJwtStart === undefined || (searchedJwtStart >= 0 && searchedJwtStart < headerStart)))
      searchedJwtStart = text.indexOf(jwtStart, headerStart)
    if (
      isJwtShape &&
      searchedJwtStart !== undefined &&
      searchedJwtStart >= 0 &&
      searchedJwtStart + jwtStart.length + minimumJwtSegmentLength <= headerEnd
    )
      spans.push({ start: searchedJwtStart, end: signatureEnd })
    headerStart = headerEnd
  }
  return spans
}

const withoutJwts = (text: string) => {
  const spans = jwtSpansOf(text)
  if (spans.length === 0) return text
  const parts: string[] = []
  let kept = 0
  for (const span of spans) {
    if (span.start >= kept) parts.push(text.slice(kept, span.start), '[redacted]')
    kept = Math.max(kept, span.end)
  }
  parts.push(text.slice(kept))
  return parts.join('')
}

export const redacted = (text: string, secrets: readonly string[]) =>
  withoutJwts(secrets.reduce((result, secret) => result.replaceAll(secret, '[redacted]'), text)).replace(
    subscriptionTokenFormat,
    '[redacted]',
  )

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
type Fragments = { pieces: Set<string>; hashes: Set<number> }
const fragmentsBySecrets = new WeakMap<readonly string[], Fragments>()

const hashBase = 65_599
const leadingCharWeight = Array.from({ length: fragmentLength - 1 }).reduce<number>(
  (weight) => Math.imul(weight, hashBase),
  1,
)

const fragmentHashOf = (text: string) => {
  let hash = 0
  for (let index = 0; index < fragmentLength; index++) hash = (Math.imul(hash, hashBase) + text.charCodeAt(index)) | 0
  return hash
}

const signingPartOf = (secret: string) => {
  const segments = secret.split('.')
  return segments.length === 3 ? (segments[2] ?? '') : secret.replace(publicTokenPrefix, '')
}

const fragmentsOf = (secrets: readonly string[]) => {
  const known = fragmentsBySecrets.get(secrets)
  if (known) return known
  const pieces = new Set<string>()
  for (const signingPart of secrets.map(signingPartOf))
    for (let start = 0; start + fragmentLength <= signingPart.length; start++)
      pieces.add(signingPart.slice(start, start + fragmentLength))
  const fragments = { pieces, hashes: new Set([...pieces].map(fragmentHashOf)) }
  fragmentsBySecrets.set(secrets, fragments)
  return fragments
}

const findFragments = (text: string, { pieces, hashes }: Fragments, isDoneAt: (start: number) => boolean) => {
  if (pieces.size === 0 || text.length < fragmentLength) return
  let hash = fragmentHashOf(text)
  for (let start = 0; ; start++) {
    if (hashes.has(hash) && pieces.has(text.slice(start, start + fragmentLength)) && isDoneAt(start)) return
    const next = start + fragmentLength
    if (next >= text.length) return
    const withoutLeading = (hash - Math.imul(text.charCodeAt(start), leadingCharWeight)) | 0
    hash = (Math.imul(withoutLeading, hashBase) + text.charCodeAt(next)) | 0
  }
}

const fragmentMaskOf = (text: string, fragments: Fragments) => {
  const mask = new Uint8Array(text.length)
  findFragments(text, fragments, (start) => {
    mask.fill(1, start, start + fragmentLength)
    return false
  })
  return mask
}

const isHoldingFragment = (text: string, fragments: Fragments) => {
  let isHolding = false
  findFragments(text, fragments, () => {
    isHolding = true
    return true
  })
  return isHolding
}

type StreamTail = { text: string; endsRedacted: boolean }
const noTail: StreamTail = { text: '', endsRedacted: false }
const maximumStreamTails = 1024

const continuedRedactionOf = (tail: StreamTail, value: string, fragments: Fragments) => {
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
const maximumInflatedBundleBytes = 32 * 1024 * 1024
const minimumObjectCharge = 256
const offsetDeltaType = 6
const referenceDeltaType = 7
const packHeaderBytes = 12
const objectTypeNames = ['', 'commit', 'tree', 'blob', 'tag']

export class UncheckableBundle extends Error {
  constructor() {
    super('refused: these commits could not be checked for a secret')
  }
}

type PackEntry = { type: number; data: Buffer; baseOffset?: number; baseId?: string }
type PackObject = { type: number; content: Buffer }

const byteAt = (bytes: Buffer, offset: number) => {
  const byte = bytes[offset]
  if (byte === undefined) throw new UncheckableBundle()
  return byte
}

const endOfVarintFrom = (pack: Buffer, offset: number) => {
  let end = offset
  while (byteAt(pack, end) & 0x80) end++
  return end + 1
}

const baseDistanceAt = (pack: Buffer, offset: number) => {
  let at = offset
  let byte = byteAt(pack, at++)
  let distance = byte & 0x7f
  while (byte & 0x80) {
    byte = byteAt(pack, at++)
    distance = (distance + 1) * 128 + (byte & 0x7f)
  }
  return { distance, end: at }
}

const packOf = (bundle: Buffer) => {
  const headerEnd = bundle.indexOf('\n\n')
  if (headerEnd < 0) throw new UncheckableBundle()
  const header = bundle.toString('latin1', 0, headerEnd)
  const pack = bundle.subarray(headerEnd + 2)
  if (pack.length < packHeaderBytes || pack.toString('latin1', 0, 4) !== 'PACK') throw new UncheckableBundle()
  const isSha256 = /^-?[0-9a-f]{64}( |$)/m.test(header)
  return { header, pack, objectIdBytes: isSha256 ? 32 : 20, hashAlgorithm: isSha256 ? 'sha256' : 'sha1' } as const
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

const createBudget = () => {
  let remaining = maximumInflatedBundleBytes
  return {
    remaining: () => remaining,
    charge: (bytes: number) => {
      remaining -= Math.max(bytes, minimumObjectCharge)
      if (remaining < 0) throw new UncheckableBundle()
    },
  }
}

const packEntriesOf = (pack: Buffer, objectIdBytes: number, budget: ReturnType<typeof createBudget>) => {
  const entries = new Map<number, PackEntry>()
  let offset = packHeaderBytes
  for (let remaining = pack.readUInt32BE(8); remaining > 0; remaining--) {
    const entryOffset = offset
    const type = (byteAt(pack, offset) >> 4) & 7
    offset = endOfVarintFrom(pack, offset)
    const entry: Omit<PackEntry, 'data'> = { type }
    if (type === offsetDeltaType) {
      const { distance, end } = baseDistanceAt(pack, offset)
      entry.baseOffset = entryOffset - distance
      offset = end
    }
    if (type === referenceDeltaType) {
      entry.baseId = pack.toString('hex', offset, offset + objectIdBytes)
      offset += objectIdBytes
    }
    if (!objectTypeNames[type] && type !== offsetDeltaType && type !== referenceDeltaType) throw new UncheckableBundle()
    if (offset >= pack.length) throw new UncheckableBundle()
    const { buffer, engine } = inflatedAt(pack, offset, Math.max(budget.remaining(), 1))
    budget.charge(buffer.length)
    offset += engine.bytesWritten
    entries.set(entryOffset, { ...entry, data: buffer })
  }
  return entries
}

const deltaAppliedTo = (base: Buffer, delta: Buffer, budget: ReturnType<typeof createBudget>) => {
  let at = 0
  const sizeAt = () => {
    let size = 0
    for (let shift = 0, byte = 0x80; byte & 0x80; shift += 7) {
      byte = byteAt(delta, at++)
      size += (byte & 0x7f) * 2 ** shift
    }
    return size
  }
  if (sizeAt() !== base.length) throw new UncheckableBundle()
  const resultSize = sizeAt()
  budget.charge(resultSize)
  const result = Buffer.alloc(resultSize)
  let written = 0
  while (at < delta.length) {
    const operation = byteAt(delta, at++)
    if (operation === 0) throw new UncheckableBundle()
    const isCopy = (operation & 0x80) !== 0
    let start = at
    let size = operation
    if (isCopy) {
      start = 0
      size = 0
      for (let bit = 0; bit < 4; bit++) if (operation & (1 << bit)) start += byteAt(delta, at++) * 2 ** (8 * bit)
      for (let bit = 0; bit < 3; bit++) if (operation & (0x10 << bit)) size += byteAt(delta, at++) * 2 ** (8 * bit)
      if (size === 0) size = 0x10000
    }
    const source = isCopy ? base : delta
    if (start + size > source.length || written + size > resultSize) throw new UncheckableBundle()
    source.copy(result, written, start, start + size)
    written += size
    if (!isCopy) at += size
  }
  if (written !== resultSize) throw new UncheckableBundle()
  return result
}

const objectIdOf = ({ type, content }: PackObject, hashAlgorithm: 'sha1' | 'sha256') =>
  new Bun.CryptoHasher(hashAlgorithm)
    .update(`${objectTypeNames[type]} ${content.length}\0`)
    .update(content)
    .digest('hex')

const resolvedEntryOf = (
  entry: PackEntry | undefined,
  resolved: Map<number, PackObject>,
  offsetsById: Map<string, number>,
  budget: ReturnType<typeof createBudget>,
): PackObject => {
  if (!entry) throw new UncheckableBundle()
  if (entry.baseOffset === undefined && entry.baseId === undefined) return { type: entry.type, content: entry.data }
  const baseOffset = entry.baseOffset ?? offsetsById.get(entry.baseId ?? '')
  const base = baseOffset === undefined ? undefined : resolved.get(baseOffset)
  if (!base) throw new UncheckableBundle()
  return { type: base.type, content: deltaAppliedTo(base.content, entry.data, budget) }
}

function* bundleContentsOf(bundle: Buffer) {
  const { header, pack, objectIdBytes, hashAlgorithm } = packOf(bundle)
  yield header
  const budget = createBudget()
  const entries = packEntriesOf(pack, objectIdBytes, budget)
  const resolved = new Map<number, PackObject>()
  const waiting = new Map<string, number[]>()
  const ready: number[] = []
  for (const [offset, entry] of entries) {
    const base = entry.baseOffset === undefined ? entry.baseId : `@${entry.baseOffset}`
    if (base === undefined) ready.push(offset)
    else waiting.set(base, [...(waiting.get(base) ?? []), offset])
  }
  const offsetsById = new Map<string, number>()
  for (let offset = ready.pop(); offset !== undefined; offset = ready.pop()) {
    const object = resolvedEntryOf(entries.get(offset), resolved, offsetsById, budget)
    resolved.set(offset, object)
    yield object.content.toString('latin1')
    const id = objectIdOf(object, hashAlgorithm)
    offsetsById.set(id, offset)
    for (const key of [`@${offset}`, id]) {
      ready.push(...(waiting.get(key) ?? []))
      waiting.delete(key)
    }
  }
  if (resolved.size !== entries.size) throw new UncheckableBundle()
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
    if (redacted(content, secrets) !== content || isHoldingFragment(content, fragments)) return true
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
