import { expect, test } from 'bun:test'
import { type Docker, DockerError } from './docker.ts'
import { harnessEnvironment } from './harnesses.ts'
import {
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

test('login runs the documented command in a one-off TTY container of the pinned image on the credentials volume, as uid 10001', () => {
  expect(credentialsContainerBodyOf('spyria-', image, 'claude-code', 'login')).toEqual({
    Image: image,
    User: '10001:10001',
    Entrypoint: ['claude-agent-acp', '--cli', 'auth', 'login', '--claudeai'],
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
        { Type: 'volume', Source: 'spyria-cred-claude-code', Target: '/home/spyria/.claude' },
        { Type: 'volume', Source: 'spyria-harnesses', Target: '/harnesses', ReadOnly: true },
      ],
    },
  })
})

test('logout deletes the credentials file without a network or a terminal', () => {
  expect(credentialsContainerBodyOf('spyria-', image, 'claude-code', 'logout')).toMatchObject({
    User: '10001:10001',
    Entrypoint: ['rm', '-f', '/home/spyria/.claude/.credentials.json'],
    Tty: false,
    OpenStdin: false,
    HostConfig: {
      NetworkMode: 'none',
      Mounts: [{ Source: 'spyria-cred-claude-code', Target: '/home/spyria/.claude' }],
    },
  })
})

test('the credentials reader is never started and mounts the volume where the image owns an empty directory', () => {
  expect(credentialsReaderBodyOf('spyria-', image, 'claude-code')).toMatchObject({
    Image: image,
    User: '10001:10001',
    NetworkDisabled: true,
    HostConfig: { NetworkMode: 'none', Mounts: [{ Source: 'spyria-cred-claude-code', Target: '/workspace/project' }] },
  })
})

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

test('login codex runs the device sign-in in a one-off TTY container on the Codex volume, as uid 10001', () => {
  expect(credentialsContainerBodyOf('spyria-', image, 'codex', 'login')).toEqual({
    Image: image,
    User: '10001:10001',
    Entrypoint: ['codex-acp', 'cli', 'login', '--device-auth'],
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
        { Type: 'volume', Source: 'spyria-cred-codex', Target: '/home/spyria/.codex' },
        { Type: 'volume', Source: 'spyria-harnesses', Target: '/harnesses', ReadOnly: true },
      ],
    },
  })
})

test('logout codex deletes auth.json without a network or a terminal', () => {
  expect(credentialsContainerBodyOf('spyria-', image, 'codex', 'logout')).toMatchObject({
    User: '10001:10001',
    Entrypoint: ['rm', '-f', '/home/spyria/.codex/auth.json'],
    Tty: false,
    OpenStdin: false,
    HostConfig: { NetworkMode: 'none', Mounts: [{ Source: 'spyria-cred-codex', Target: '/home/spyria/.codex' }] },
  })
})

test('the Codex reader mounts its volume where the image owns an empty directory', () => {
  expect(credentialsReaderBodyOf('spyria-', image, 'codex')).toMatchObject({
    NetworkDisabled: true,
    HostConfig: { NetworkMode: 'none', Mounts: [{ Source: 'spyria-cred-codex', Target: '/workspace/project' }] },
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
  ['POST', '/api/workspace/commit'],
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
