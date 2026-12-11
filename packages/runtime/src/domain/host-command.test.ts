import { afterAll, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultDeployment, harnessIds } from '@spyria/kernel'
import { hostCommandOf, hostScriptOf, hostUpdateCommandOf } from './host-command.ts'

const fakeBin = mkdtempSync(join(tmpdir(), 'spyria-host-script-'))
afterAll(() => rmSync(fakeBin, { recursive: true, force: true }))

const writeExecutable = (name: string, body: string) => {
  writeFileSync(join(fakeBin, name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(fakeBin, name), 0o755)
}

type Machine = { dockerRunning?: boolean; rootless?: boolean; system?: 'Linux' | 'Darwin' }

const runScript = (
  script: string,
  args: string[],
  { dockerRunning = true, rootless = false, system = 'Linux' }: Machine = {},
) => {
  const calls = join(fakeBin, `calls-${crypto.randomUUID()}`)
  writeExecutable(
    'docker',
    [
      `echo "$*" >> "${calls}"`,
      `[ "$1" = info ] && [ ${dockerRunning ? 1 : 0} = 0 ] && exit 1`,
      `[ "$1" = info ] && [ "$2" = -f ] && echo '${rootless ? '[name=seccomp name=rootless]' : '[name=seccomp]'}'`,
      'exit 0',
    ].join('\n'),
  )
  writeExecutable('stat', 'echo 991')
  writeExecutable('uname', `echo ${system}`)
  const run = Bun.spawnSync(['sh', '-s', '--', ...args], {
    stdin: new TextEncoder().encode(script),
    env: { PATH: `${fakeBin}:/usr/bin:/bin`, XDG_RUNTIME_DIR: '/run/user/1000' },
  })
  const dockerCalls = (() => {
    try {
      return readFileSync(calls, 'utf8').trim().split('\n')
    } catch {
      return []
    }
  })()
  return { exitCode: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString(), dockerCalls }
}

const hardening = '--cap-drop ALL --security-opt no-new-privileges --read-only'
const workspaceScript = hostScriptOf({ deployment: defaultDeployment, origin: 'https://spyria.test' })

test('the command shown is one line that pipes the instance’s script to sh with the one-time code, never in the URL', () => {
  expect(hostCommandOf({ deployment: defaultDeployment, origin: 'https://spyria.test', code: 'ABCDEFGH' })).toBe(
    'curl -fsSL https://spyria.test/host.sh | sh -s -- ABCDEFGH',
  )
  expect(
    hostCommandOf({ deployment: defaultDeployment, origin: 'http://localhost:5173', code: 'ABCDEFGH', personal: true }),
  ).toBe('curl -fsSL http://localhost:5173/host.sh | sh -s -- ABCDEFGH --personal')
})

test('the personal command signs in to the chosen tool after the script, in the member’s own terminal', () => {
  for (const tool of harnessIds)
    expect(
      hostCommandOf({
        deployment: 'spyria-prod',
        origin: 'https://spyria.test',
        code: 'ABCDEFGH',
        personal: true,
        signIn: tool,
      }),
    ).toBe(
      `curl -fsSL https://spyria.test/host.sh | sh -s -- ABCDEFGH --personal && docker exec -it spyria-prod-host spyria-host login ${tool}`,
    )
})

test('the update command runs the same script without a code', () => {
  const updateOf = hostUpdateCommandOf({ deployment: defaultDeployment, origin: 'https://spyria.test' })
  expect(updateOf({ ownerId: null })).toBe('curl -fsSL https://spyria.test/host.sh | sh -s -- --update')
  expect(updateOf({ ownerId: 'user-alice' })).toBe(
    'curl -fsSL https://spyria.test/host.sh | sh -s -- --update --personal',
  )
})

test('the script replaces spyria-host and its state, passes on the proxy settings, hardens the container and pairs it with the code', () => {
  const { exitCode, stdout, dockerCalls } = runScript(workspaceScript, ['ABCDEFGH'])
  expect(exitCode).toBe(0)
  expect(dockerCalls.slice(2)).toEqual([
    'rm -f spyria-host',
    'volume rm spyria-host',
    `run -d --name spyria-host --restart unless-stopped -e HTTPS_PROXY -e HTTP_PROXY -e NO_PROXY --group-add 991 -v /var/run/docker.sock:/var/run/docker.sock ${hardening} -v spyria-host:/state spyria-host https://spyria.test/h/ABCDEFGH`,
  ])
  expect(stdout).toContain('It connects out to https://spyria.test and opens no port.')
  expect(stdout).not.toContain('ABCDEFGH')
})

test('the script picks rootless Docker’s socket, or the macOS socket group, by itself', () => {
  const rootless = runScript(workspaceScript, ['ABCDEFGH'], { rootless: true })
  expect(rootless.dockerCalls.at(-1)).toContain(' --user 0 -v /run/user/1000/docker.sock:/var/run/docker.sock ')
  const mac = runScript(workspaceScript, ['ABCDEFGH'], { system: 'Darwin' })
  expect(mac.dockerCalls.at(-1)).toContain(' --group-add 0 -v /var/run/docker.sock:/var/run/docker.sock ')
})

test('the script stops with a plain reason when Docker is not running or the code is missing, and changes nothing', () => {
  const stopped = runScript(workspaceScript, ['ABCDEFGH'], { dockerRunning: false })
  expect(stopped.exitCode).toBe(1)
  expect(stopped.stderr).toBe('Docker is not running. Start Docker, then run the command again.\n')
  expect(stopped.dockerCalls).toEqual(['info'])
  const withoutCode = runScript(workspaceScript, [])
  expect(withoutCode.exitCode).toBe(1)
  expect(withoutCode.stderr).toBe('Copy the command again from Spyria: it carries a one-time code.\n')
  expect(withoutCode.dockerCalls).toEqual([])
})

test('a personal update keeps the state volume and runs the published image of another deployment against the origin', () => {
  const script = hostScriptOf({
    deployment: 'spyria-prod',
    origin: 'https://spyria.test',
    image: 'ghcr.io/camil-h/spyria-host:1.2.0',
  })
  const { exitCode, dockerCalls } = runScript(script, ['--update', '--personal'])
  expect(exitCode).toBe(0)
  expect(dockerCalls).not.toContain('volume rm spyria-prod-host')
  expect(dockerCalls.at(-1)).toBe(
    `run -d --name spyria-prod-host --restart unless-stopped -e SPYRIA_DEPLOYMENT=spyria-prod -e HTTPS_PROXY -e HTTP_PROXY -e NO_PROXY --group-add 991 -v /var/run/docker.sock:/var/run/docker.sock ${hardening} -v spyria-prod-host:/state ghcr.io/camil-h/spyria-host:1.2.0 --personal https://spyria.test`,
  )
})

test('on localhost the script builds the host from the repo unless an image is published, and reaches the server through the Docker host', () => {
  const local = runScript(hostScriptOf({ deployment: defaultDeployment, origin: 'http://localhost:5173' }), [
    'ABCDEFGH',
    '--personal',
  ])
  expect(local.dockerCalls[2]).toBe('build -q -t spyria-host apps/host')
  expect(local.dockerCalls.at(-1)).toContain(' --add-host host.docker.internal:host-gateway ')
  expect(local.dockerCalls.at(-1)).toEndWith(' spyria-host --personal http://host.docker.internal:5173/h/ABCDEFGH')
  const published = runScript(
    hostScriptOf({
      deployment: defaultDeployment,
      origin: 'http://localhost:5173',
      image: 'ghcr.io/camil-h/spyria-host:1.2.0',
    }),
    ['ABCDEFGH'],
  )
  expect(published.dockerCalls.some((call) => call.startsWith('build'))).toBe(false)
})

test('a script cut off while downloading runs nothing, as every step waits for its last line', () => {
  const lastLine = 'set_up_host "$@"\n'
  expect(workspaceScript).toEndWith(`\n${lastLine}`)
  const cutOff = runScript(workspaceScript.slice(0, -lastLine.length), ['ABCDEFGH'])
  expect(cutOff.exitCode).toBe(0)
  expect(cutOff.dockerCalls).toEqual([])
})
