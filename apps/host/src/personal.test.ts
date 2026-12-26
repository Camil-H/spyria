import { expect, test } from 'bun:test'
import { type Docker, DockerError } from './docker.ts'
import { harnessEnvironment } from './harnesses.ts'
import {
  createStreamRedactor,
  credentialsContainerBodyOf,
  credentialsReaderBodyOf,
  credentialsTools,
  isAllowedOnPersonalHost,
  readCredentials,
  redacted,
} from './personal.ts'

const image = `sha256:${'a'.repeat(64)}`
const accessToken = 'sk-ant-oat01-FAKEACCESS-dummy-file-000000000000'
const refreshToken = 'sk-ant-ort01-FAKEREFRESH-dummy-file-0000000000'
const credentialsFile = JSON.stringify({
  claudeAiOauth: { accessToken, refreshToken, expiresAt: 4102444800000, subscriptionType: 'max' },
})

const fakeJwt = (claims: object) =>
  `${btoa(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).replaceAll('=', '')}.${btoa(JSON.stringify(claims)).replaceAll('=', '')}.FAKESIGNATURE-dummy`
const codexTokens = {
  id_token: fakeJwt({ sub: 'auth0|FAKEUSER', email: 'dummy@example.invalid' }),
  access_token: fakeJwt({ sub: 'auth0|FAKEUSER', scp: ['openid'] }),
  refresh_token: 'rt_FAKEREFRESH-dummy-file-0000000000000000',
  account_id: 'FAKEACCOUNT-0000',
}
const codexAuthFile = JSON.stringify({ OPENAI_API_KEY: null, auth_mode: 'chatgpt', tokens: codexTokens })
const codexApiKey = 'sk-proj-FAKEKEY-dummy-file-000000000000'
const codexApiKeyFile = JSON.stringify({ OPENAI_API_KEY: codexApiKey, auth_mode: 'apikey' })

const changedAt = 1_760_000_000
const tarOf = (content: string, modifiedAt = changedAt) => {
  const header = new Array(512).fill('\0')
  header.splice(0, 17, ...'.credentials.json')
  header.splice(124, 12, ...`${content.length.toString(8).padStart(11, '0')}\0`)
  header.splice(136, 12, ...`${modifiedAt.toString(8).padStart(11, '0')}\0`)
  return `${header.join('')}${content}${'\0'.repeat(1024)}`
}
const dockerWithArchive =
  (archive: string | undefined, codexArchive?: string): Docker =>
  async (_method, path) => {
    const found = path.startsWith('/containers/spyria-cred-codex-reader/archive?path=/workspace/project/auth.json')
      ? codexArchive
      : path.startsWith('/containers/spyria-cred-claude-code-reader/archive?path=/workspace/project/.credentials.json')
        ? archive
        : (() => {
            throw new Error(`unexpected ${path}`)
          })()
    if (found === undefined) throw new DockerError(404, 'Could not find the file')
    return found as never
  }

test('signedIn follows the presence of the credentials file, its change time is reported and its token values are kept for redaction', async () => {
  expect(await readCredentials(dockerWithArchive(tarOf(credentialsFile)), 'spyria-')).toEqual({
    signedIn: ['claude-code'],
    secrets: [accessToken, refreshToken],
    credentialsChangedAt: { 'claude-code': changedAt },
  })
  expect(
    (await readCredentials(dockerWithArchive(tarOf(credentialsFile, changedAt + 60)), 'spyria-')).credentialsChangedAt,
  ).toEqual({ 'claude-code': changedAt + 60 })
  expect(await readCredentials(dockerWithArchive(undefined), 'spyria-')).toEqual({
    signedIn: [],
    secrets: [],
    credentialsChangedAt: {},
  })
})

test('the token formats and the exact current token values are redacted, the rest of the frame stays valid JSON', async () => {
  const { secrets } = await readCredentials(dockerWithArchive(tarOf(credentialsFile)), 'spyria-')
  const httpBody = JSON.stringify({
    output: `${credentialsFile}\nother sk-ant-oat01-Older_token-1 sk-ant-ort01-x`,
    ok: 1,
  })
  expect(JSON.parse(redacted(httpBody, ['custom-token-value-1', ...secrets]))).toEqual({
    output: `${JSON.stringify({
      claudeAiOauth: {
        accessToken: '[redacted]',
        refreshToken: '[redacted]',
        expiresAt: 4102444800000,
        subscriptionType: 'max',
      },
    })}\nother [redacted] [redacted]`,
    ok: 1,
  })
})

test.each([
  ['claude-code', ['claude-agent-acp', '--cli', 'auth', 'login', '--claudeai'], '/home/spyria/.claude'],
  ['codex', ['codex-acp', 'cli', 'login', '--device-auth'], '/home/spyria/.codex'],
] as const)(
  'login %s runs its documented sign-in in a one-off TTY container of the pinned image on its credentials volume, as uid 10001',
  (tool, entrypoint, target) => {
    expect(credentialsContainerBodyOf('spyria-', image, tool, 'login')).toEqual({
      Image: image,
      User: '10001:10001',
      Entrypoint: [...entrypoint],
      Env: harnessEnvironment,
      Tty: true,
      OpenStdin: true,
      StdinOnce: true,
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Labels: { 'spyria.managed': '1' },
      HostConfig: {
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
        ReadonlyRootfs: true,
        NetworkMode: 'bridge',
        AutoRemove: true,
        Tmpfs: { '/home/spyria': 'uid=10001,gid=10001,mode=0700', '/tmp': '' },
        Mounts: [
          { Type: 'volume', Source: `spyria-cred-${tool}`, Target: target },
          { Type: 'volume', Source: 'spyria-harnesses', Target: '/harnesses', ReadOnly: true },
        ],
      },
    })
  },
)

test.each([
  ['claude-code', '/home/spyria/.claude', '.credentials.json'],
  ['codex', '/home/spyria/.codex', 'auth.json'],
] as const)('logout %s deletes its credentials file without a network or a terminal', (tool, target, file) => {
  expect(credentialsContainerBodyOf('spyria-', image, tool, 'logout')).toMatchObject({
    User: '10001:10001',
    Entrypoint: ['rm', '-f', `${target}/${file}`],
    Tty: false,
    OpenStdin: false,
    HostConfig: { NetworkMode: 'none', Mounts: [{ Source: `spyria-cred-${tool}`, Target: target }] },
  })
})

test.each(['claude-code', 'codex'] as const)(
  'the %s credentials reader is never started and mounts the volume where the image owns an empty directory',
  (tool) => {
    expect(credentialsReaderBodyOf('spyria-', image, tool)).toMatchObject({
      Image: image,
      User: '10001:10001',
      NetworkDisabled: true,
      HostConfig: { NetworkMode: 'none', Mounts: [{ Source: `spyria-cred-${tool}`, Target: '/workspace/project' }] },
    })
  },
)

test('signedIn includes codex only for a ChatGPT auth.json, and its token values and API key are kept for redaction', async () => {
  expect(await readCredentials(dockerWithArchive(undefined, tarOf(codexAuthFile)), 'spyria-')).toEqual({
    signedIn: ['codex'],
    secrets: [codexTokens.id_token, codexTokens.access_token, codexTokens.refresh_token],
    credentialsChangedAt: { codex: changedAt },
  })
  expect(await readCredentials(dockerWithArchive(tarOf(credentialsFile), tarOf(codexApiKeyFile)), 'spyria-')).toEqual({
    signedIn: ['claude-code'],
    secrets: [accessToken, refreshToken, codexApiKey],
    credentialsChangedAt: { 'claude-code': changedAt, codex: changedAt },
  })
})

test('a JWT, the exact Codex refresh token and the API key are redacted, the account id stays', async () => {
  const { secrets } = await readCredentials(dockerWithArchive(undefined, tarOf(codexAuthFile)), 'spyria-')
  const frame = JSON.stringify({
    output: `${codexAuthFile}\nother ${fakeJwt({ sub: 'another' })} ${codexApiKey}`,
    ok: 1,
  })
  expect(JSON.parse(redacted(frame, [...secrets, codexApiKey]))).toEqual({
    output: `${JSON.stringify({
      OPENAI_API_KEY: null,
      auth_mode: 'chatgpt',
      tokens: {
        id_token: '[redacted]',
        access_token: '[redacted]',
        refresh_token: '[redacted]',
        account_id: 'FAKEACCOUNT-0000',
      },
    })}\nother [redacted] [redacted]`,
    ok: 1,
  })
})

test('the credentials stores are keyed by the harness ids of the registry', () => {
  expect(credentialsTools).toEqual(['claude-code', 'codex'])
})

const conversationId = '0b6f2c1e-1f8a-4c55-9f0e-6f1d2a3b4c5d'

test.each([
  ['POST', '/api/bash/execute_bash_command'],
  ['GET', '/api/file/download?path=/home/spyria/.claude/.credentials.json'],
  ['GET', `/api/conversations/${conversationId}/workspace/x`],
  ['GET', '/api/conversations/search'],
  ['POST', `/api/conversations/${conversationId}/../../bash/execute_bash_command`],
  ['DELETE', '/api/conversations'],
  ['POST', `/api/conversations/${conversationId}/switch_llm`],
  ['GET', `/api/conversations/${conversationId}/agent_final_response`],
  ['GET', `/api/conversations/${conversationId}/questions/${conversationId}`],
  ['POST', `/api/conversations/${conversationId}/questions/../../interrupt`],
  ['POST', `/api/conversations/${conversationId}/restart/../../bash`],
  ['GET', `/api/conversations/${conversationId}/restart`],
  ['POST', '/api/workspace/tree'],
  ['GET', '/api/workspace/../conversations'],
  ['GET', '/api/workspace/file?path=../x/y'],
  ['POST', '/api/workspace/push'],
  ['GET', '/api/workspace/merge'],
  ['GET', '/api/workspace/fetch'],
  ['POST', '/api/workspace/status'],
  ['POST', '/api/workspace/media'],
  ['POST', '/api/workspace/chunk'],
  ['GET', '/api/workspace/download'],
])('a personal host refuses %s %s', (method, path) => {
  expect(isAllowedOnPersonalHost(method, path)).toBe(false)
})

test.each([
  '/sockets/bash-events',
  `/sockets/events/${conversationId}?after=1&x=2`,
  `/sockets/events/${conversationId}?resend_mode=all`,
  `/sockets/events/${conversationId}?resend_mode=since&after_timestamp=2026-10-10T10%3A00%3A00.000000`,
])('a personal host refuses the WebSocket %s', (path) => {
  expect(isAllowedOnPersonalHost('WS', path)).toBe(false)
})

test.each([
  ['GET', '/ready'],
  ['POST', '/api/conversations'],
  ['GET', `/api/conversations/${conversationId}`],
  ['DELETE', `/api/conversations/${conversationId}`],
  ['POST', `/api/conversations/${conversationId}/events`],
  ['POST', `/api/conversations/${conversationId}/joins`],
  ['POST', `/api/conversations/${conversationId}/attachments`],
  ['POST', `/api/conversations/${conversationId}/attachment_pieces`],
  ['POST', `/api/conversations/${conversationId}/interrupt`],
  ['POST', `/api/conversations/${conversationId}/restart`],
  ['POST', `/api/conversations/${conversationId}/switch_acp_model`],
  ['POST', `/api/conversations/${conversationId}/questions/${conversationId}`],
  ['GET', '/api/workspace/tree?path=src%2Futil'],
  ['GET', '/api/workspace/file?path=README.md'],
  ['GET', '/api/workspace/media?path=out%2Fchart.png'],
  ['GET', '/api/workspace/chunk?token=0b6f2c1e-1f8a-4c55-9f0e-6f1d2a3b4c5d&start=0&end=4194304'],
  ['GET', '/api/workspace/changes?base=main'],
  ['GET', '/api/workspace/commits?base=main'],
  ['GET', '/api/workspace/status?base=main'],
  ['GET', '/api/workspace/checks'],
  ['POST', '/api/workspace/bundle'],
  ['POST', '/api/workspace/fetch'],
  ['POST', '/api/workspace/merge'],
  ['POST', '/api/workspace/pushed'],
  ['POST', '/api/workspace/repository'],
  ['POST', '/api/workspace/screenshot'],
  ['POST', '/api/workspace/checks'],
  ['POST', '/api/workspace/download'],
  ['POST', '/api/workspace/forget'],
  ['WS', `/sockets/events/${conversationId}`],
  ['WS', `/sockets/events/${conversationId}?after=42`],
])('a personal host forwards %s %s', (method, path) => {
  expect(isAllowedOnPersonalHost(method, path)).toBe(true)
})

const chunkPathOf = (start: string | number, end: string | number, extra = '') =>
  `/api/workspace/chunk?token=0b6f2c1e-1f8a-4c55-9f0e-6f1d2a3b4c5d&start=${start}&end=${end}${extra}`
const mebibytes = 1024 * 1024

test.each([
  [0, 4 * mebibytes],
  [4 * mebibytes - 4096, 8 * mebibytes],
  [8 * mebibytes - 4096, 12 * mebibytes],
])('a personal host forwards a download chunk that overlaps the one before it by 4 KB: %p to %p', (start, end) => {
  expect(isAllowedOnPersonalHost('GET', chunkPathOf(start, end))).toBe(true)
})

test.each([
  [0, 100],
  [4 * mebibytes - 4096, 4 * mebibytes + 10],
  [4 * mebibytes, 8 * mebibytes],
  [4 * mebibytes - 4095, 8 * mebibytes + 1],
  [10, 4 * mebibytes + 10],
  ['0x0', 4 * mebibytes],
  ['', 4 * mebibytes],
  [0, '4e6'],
])(
  'a personal host refuses a download chunk off the overlapping layout, which could split a secret across two answers: %p to %p',
  (start, end) => {
    expect(isAllowedOnPersonalHost('GET', chunkPathOf(start, end))).toBe(false)
  },
)

test('a personal host reads the range the runtime will read when a parameter is repeated', () => {
  expect(isAllowedOnPersonalHost('GET', chunkPathOf(0, 4 * mebibytes, '&start=10&end=20'))).toBe(true)
  expect(
    isAllowedOnPersonalHost('GET', `/api/workspace/chunk?start=10&end=20&token=t&start=0&end=${4 * mebibytes}`),
  ).toBe(false)
})

const streamedToken = 'sk-ant-oat01-Qx7Lm2Vb9Rt4Kp8Zw1Hd6Jn3Fs5Gc0YeUa'
const streamedSecrets = [streamedToken]
const piecesOf = (text: string, size: number) =>
  Array.from({ length: Math.ceil(text.length / size) }, (_, index) => text.slice(index * size, (index + 1) * size))
const messageChunkOf = (text: string) =>
  JSON.stringify({ seq: 1, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } })
const terminalChunkOf = (toolCallId: string, data: string) =>
  JSON.stringify({
    update: { sessionUpdate: 'tool_call_update', toolCallId, _meta: { terminal_output_delta: { data } } },
  })
const longestTokenPieceIn = (text: string) => {
  const signingPart = streamedToken.slice('sk-ant-oat01-'.length)
  let longest = 0
  for (let start = 0; start < signingPart.length; start++)
    for (
      let end = start + longest + 1;
      end <= signingPart.length && text.includes(signingPart.slice(start, end));
      end++
    )
      longest = end - start
  return longest
}

test.each([1, 3, 5, 11])(
  'a token streamed %i characters a message reaches the server redacted, its text around it untouched',
  (size) => {
    const redactStream = createStreamRedactor(() => streamedSecrets)
    const streamed = piecesOf(`Here it is: ${streamedToken} and that is all.`, size)
      .map((piece) => JSON.parse(redactStream(messageChunkOf(piece))).update.content.text)
      .join('')
    expect(streamed).toStartWith('Here it is: ')
    expect(streamed).toEndWith(' and that is all.')
    expect(streamed).toContain('[redacted]')
    expect(longestTokenPieceIn(streamed)).toBeLessThan(8)
  },
)

test('a token split between two tool calls streaming at once is redacted in each of them', () => {
  const redactStream = createStreamRedactor(() => streamedSecrets)
  const outputs: Record<string, string> = { 'call-a': '', 'call-b': '' }
  for (const piece of piecesOf(streamedToken, 4))
    for (const [toolCallId, data] of [
      ['call-a', piece],
      ['call-b', 'ls -la\n'],
    ] as const)
      outputs[toolCallId] += JSON.parse(
        redactStream(terminalChunkOf(toolCallId, data)),
      ).update._meta.terminal_output_delta.data
  expect(longestTokenPieceIn(outputs['call-a'] ?? '')).toBeLessThan(8)
  expect(outputs['call-b']).toBe('ls -la\n'.repeat(piecesOf(streamedToken, 4).length))
})

const toolCallOf = (toolCallId: string, rawInput: unknown) =>
  JSON.stringify({ update: { sessionUpdate: 'tool_call', toolCallId, status: 'pending', rawInput } })

test('a token split across chunks stays redacted when messages with many fields or many tool calls stream in between', () => {
  const redactStream = createStreamRedactor(() => streamedSecrets)
  const wideInput = { paths: Array.from({ length: 1100 }, (_, index) => `file-${index}.ts`) }
  let text = ''
  let call = 0
  for (const piece of piecesOf(streamedToken, 4)) {
    text += JSON.parse(redactStream(messageChunkOf(piece))).update.content.text
    redactStream(toolCallOf(`wide-${call}`, wideInput))
    for (let other = 0; other < 1100; other++) redactStream(toolCallOf(`call-${call}-${other}`, { path: 'a.ts' }))
    call++
  }
  expect(longestTokenPieceIn(text)).toBeLessThan(8)
})

test('a piece of a token is redacted in a field that is not joined across messages, such as the end of a command output', () => {
  const redactStream = createStreamRedactor(() => streamedSecrets)
  const update = {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call-a',
    rawOutput: { formatted_output: `…${streamedToken.slice(20)}` },
  }
  const forwarded = JSON.parse(redactStream(JSON.stringify({ update })))
  expect(longestTokenPieceIn(forwarded.update.rawOutput.formatted_output)).toBeLessThan(8)
})

test('a tool call that finished starts its output afresh when its id comes back', () => {
  const redactStream = createStreamRedactor(() => streamedSecrets)
  const signingPart = streamedToken.slice('sk-ant-oat01-'.length)
  redactStream(terminalChunkOf('call-a', signingPart.slice(0, 4)))
  redactStream(
    JSON.stringify({ update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-a', status: 'completed' } }),
  )
  const next = JSON.parse(redactStream(terminalChunkOf('call-a', signingPart.slice(4, 8))))
  expect(next.update._meta.terminal_output_delta.data).toBe(signingPart.slice(4, 8))
})

test('a stream holding no token, or a host with no sign-in, passes each message through as it came', () => {
  const message = messageChunkOf('plain text that names no sign-in token')
  expect(createStreamRedactor(() => streamedSecrets)(message)).toBe(message)
  expect(createStreamRedactor(() => [])(message)).toBe(message)
  expect(createStreamRedactor(() => streamedSecrets)('not json at all')).toBe('not json at all')
})

test('a token split across messages that are not JSON is redacted too', () => {
  const redactStream = createStreamRedactor(() => streamedSecrets)
  const streamed = piecesOf(streamedToken, 6).map(redactStream).join('')
  expect(longestTokenPieceIn(streamed)).toBeLessThan(8)
})

const quadraticTokenFormat = /sk-ant-(?:oat|ort)[\w-]*|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]+/
const seededPicker = (seed: number) => {
  let state = seed
  return (count: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0
    return state % count
  }
}

test('no token format is left once redacted, in texts made of the pieces that tokens are built from', () => {
  const pick = seededPicker(7)
  const pieces = ['eyJ', 'a', 'B9', '-', '_', '.', ' ', 'xxxxxxxxxx', 'é', 'sk-ant-oat', 'sk-ant-ort', '..']
  for (let sample = 0; sample < 20_000; sample++) {
    const text = Array.from({ length: 1 + pick(30) }, () => pieces[pick(pieces.length)]).join('')
    expect(redacted(text, [])).not.toMatch(quadraticTokenFormat)
  }
  expect(redacted('see eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl ok', [])).toBe('see [redacted] ok')
})

test('redacting a long run that starts like a token takes linear time', () => {
  const started = performance.now()
  expect(redacted(`${'eyJ'.repeat(2_000_000)}.end`, [])).toEndWith('.end')
  expect(performance.now() - started).toBeLessThan(1000)
})
