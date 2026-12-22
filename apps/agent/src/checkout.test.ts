import { afterAll, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type AgentEvent, apiKey, createAgentTestbed, kindOf, textOf } from './testing.ts'

const { stateDirectory, stubCommand, launchOf, started } = createAgentTestbed()
const directory = mkdtempSync(join(tmpdir(), 'spyria-agent-checkout-'))
afterAll(() => rmSync(directory, { recursive: true, force: true }))
const token = 'ghs_installation_token_never_kept'
const isSetup = (event: AgentEvent) => event.update.toolCallId === 'spyria-setup'
const setupEnded = (event: AgentEvent) => isSetup(event) && event.completed

const git = (cwd: string, ...command: string[]) => {
  const result = Bun.spawnSync(['git', '-c', 'init.defaultBranch=main', ...command], { cwd, stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
}

const bareRepository = (name: string, files: Record<string, string>) => {
  const source = join(directory, `${name}-source`)
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(source, path, '..'), { recursive: true })
    writeFileSync(join(source, path), content)
  }
  git(source, 'init', '-q')
  git(source, 'add', '.')
  git(source, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'first')
  git(directory, 'clone', '-q', '--bare', source, `${name}.git`)
  return `file://${join(directory, `${name}.git`)}`
}

const startedStatusOf = async (call: ReturnType<typeof started>['call'], id: string) => {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; await Bun.sleep(10)) {
    const { body } = await call('GET', `/api/conversations/${id}`)
    if (body.execution_status !== 'starting') return body.execution_status
  }
  throw new Error('The agent did not finish starting')
}

const launchIn = (name: string, url: string, extra: object = {}) => {
  const workingDirectory = join(directory, `${name}-workspace`)
  const environmentFile = join(directory, `${name}-environment`)
  const repository = {
    url,
    token,
    base_branch: 'main',
    working_branch: 'spyria/fix-totals-1a2b3c',
    setup_command: 'sh .spyria/setup.sh',
  }
  const command = ['sh', '-c', `env > ${environmentFile}; exec "$@"`, 'sh', ...stubCommand]
  return {
    launch: {
      ...launchOf({ acp_command: command }),
      workspace: { working_dir: workingDirectory },
      repository,
      ...extra,
    },
    workingDirectory,
    environmentFile,
  }
}

test('a launch with a repository clones it, checks out the working branch and runs the setup script before the agent starts, as a command step; the token stays out of the agent and the repository config', async () => {
  const url = bareRepository('app', {
    'AGENTS.md': 'Rules',
    'src/AGENTS.md': 'Nested rules',
    '.spyria/setup.sh': 'echo prepared > prepared.txt',
  })
  const { call, open, create } = started()
  const { launch, workingDirectory, environmentFile } = launchIn('app', url)
  const id = await create(launch)
  const socket = open(id)
  await socket.until(kindOf('workspace'))
  expect(socket.events.find(kindOf('workspace'))?.update).toEqual({
    sessionUpdate: 'workspace',
    cwd: workingDirectory,
    branch: 'spyria/fix-totals-1a2b3c',
  })
  await socket.until(setupEnded)
  const setupEvents = socket.events.filter(isSetup).map(({ update }) => update)
  expect(socket.events.findIndex(setupEnded)).toBeLessThan(socket.events.findIndex(kindOf('session_started')))
  expect(setupEvents.at(0)).toEqual({
    sessionUpdate: 'tool_call',
    toolCallId: 'spyria-setup',
    title: 'sh .spyria/setup.sh',
    kind: 'execute',
    status: 'in_progress',
  })
  expect(setupEvents.at(-1)).toMatchObject({ status: 'completed', rawOutput: { exit_code: 0 } })
  expect(socket.events.some(kindOf('setup_failed'))).toBe(false)
  for (const file of ['AGENTS.md', 'src/AGENTS.md', 'prepared.txt'])
    expect(existsSync(join(workingDirectory, file))).toBe(true)
  expect(readFileSync(environmentFile, 'utf8')).not.toContain(token)
  expect(readFileSync(environmentFile, 'utf8')).not.toContain('GIT_CONFIG')
  expect(readFileSync(join(workingDirectory, '.git/config'), 'utf8')).not.toContain(token)
  expect(readFileSync(join(workingDirectory, '.git/config'), 'utf8')).not.toContain('extraHeader')
  await call('DELETE', `/api/conversations/${id}`)
  writeFileSync(join(workingDirectory, 'kept.txt'), 'work in progress')
  const resumed = await create({ ...launch, id: 'resumed' })
  expect((await call('GET', `/api/conversations/${resumed}`)).body).toMatchObject({ execution_status: 'idle' })
  expect(readFileSync(join(workingDirectory, 'kept.txt'), 'utf8')).toBe('work in progress')
  const resumedSocket = open(resumed)
  await resumedSocket.until(kindOf('workspace'))
  expect(resumedSocket.events.some(isSetup)).toBe(false)
})

test('a failing setup script shows its exit code and last output lines and the agent still starts; a clone failure fails the launch', async () => {
  const lines = Array.from({ length: 25 }, (_, index) => `echo line ${index + 1}`).join('\n')
  const url = bareRepository('broken', { '.spyria/setup.sh': `${lines}\necho missing tool >&2\nexit 3\n` })
  const { call, open, create } = started()
  const id = await create(launchIn('broken', url).launch)
  const socket = open(id)
  await socket.until(kindOf('setup_failed'))
  expect(socket.events.filter(isSetup).at(-1)?.update).toMatchObject({
    status: 'failed',
    rawOutput: { exit_code: 3, formatted_output: expect.stringContaining('line 1\n') },
  })
  const setupFailed = socket.events.find(kindOf('setup_failed'))
  expect(setupFailed?.completed).toBe(true)
  expect(setupFailed?.update).toEqual({
    sessionUpdate: 'setup_failed',
    command: 'sh .spyria/setup.sh',
    exitCode: 3,
    output: [...Array.from({ length: 19 }, (_, index) => `line ${index + 7}`), 'missing tool'].join('\n'),
  })
  await socket.until(kindOf('session_started'))
  expect(await startedStatusOf(call, id)).toBe('idle')
  const missing = await call(
    'POST',
    '/api/conversations',
    launchIn('missing', `file://${directory}/missing.git`).launch,
  )
  expect(missing.status).toBe(201)
  expect(missing.body).toMatchObject({ execution_status: 'error' })
  expect(String(missing.body.error)).toStartWith('The repository could not be cloned: ')
})

test('a slow setup script does not hold the launch: the conversation answers at once, starting, the output streams as live updates and the agent starts once setup ends', async () => {
  const url = bareRepository('slow', { '.spyria/setup.sh': 'echo installing\nsleep 1\necho installed\n' })
  const { call, open, create } = started()
  const startedAt = Date.now()
  const id = await create(launchIn('slow', url).launch)
  expect(Date.now() - startedAt).toBeLessThan(1000)
  expect((await call('GET', `/api/conversations/${id}`)).body).toMatchObject({ execution_status: 'starting' })
  const socket = open(id)
  await socket.until(kindOf('session_started'))
  expect(socket.events.findIndex(kindOf('session_started'))).toBeGreaterThan(socket.events.findIndex(setupEnded))
  expect(await startedStatusOf(call, id)).toBe('idle')
  const updates = socket.events.filter(isSetup)
  expect(updates.find((event) => !event.completed && event.update.rawOutput)?.update.rawOutput).toEqual({
    formatted_output: 'installing\n',
  })
  expect(updates.at(-1)?.update.rawOutput).toEqual({ formatted_output: 'installing\ninstalled\n', exit_code: 0 })
})

test('a chatty setup script streams at most one live update per 250 ms, the latest output, and ends on the whole output', async () => {
  const script = 'for line in $(seq 1 30); do echo "line $line"; sleep 0.02; done\n'
  const url = bareRepository('chatty', { '.spyria/setup.sh': script })
  const { open, create } = started()
  const id = await create(launchIn('chatty', url).launch)
  const socket = open(id)
  await socket.until(setupEnded)
  const liveOutputs = socket.events
    .filter((event) => isSetup(event) && !event.completed && event.update.rawOutput)
    .map((event) => String((event.update.rawOutput as { formatted_output: string }).formatted_output))
  const wholeOutput = Array.from({ length: 30 }, (_, index) => `line ${index + 1}\n`).join('')
  expect(liveOutputs[0]).toBe('line 1\n')
  expect(liveOutputs.length).toBeLessThan(10)
  expect(liveOutputs.every((output) => wholeOutput.startsWith(output))).toBe(true)
  expect(socket.events.filter(isSetup).at(-1)?.update.rawOutput).toEqual({
    formatted_output: wholeOutput,
    exit_code: 0,
  })
})

test('a launch with an author sets it as the repository’s commit identity, again on a resumed launch, and ignores an author with a line break', async () => {
  const url = bareRepository('authored', { 'README.md': '# authored\n' })
  const { create } = started()
  const { launch, workingDirectory } = launchIn('authored', url)
  const configured = (key: string) =>
    Bun.spawnSync(['git', 'config', '--local', key], { cwd: workingDirectory }).stdout.toString()
  const withAuthor = (author: object) => ({ ...launch, repository: { ...launch.repository, author } })
  await create({ ...withAuthor({ name: 'alice', email: '1+alice@users.noreply.github.com' }), id: 'authored' })
  expect(configured('user.name')).toBe('alice\n')
  expect(configured('user.email')).toBe('1+alice@users.noreply.github.com\n')
  writeFileSync(join(workingDirectory, 'notes.md'), 'notes\n')
  git(workingDirectory, 'add', 'notes.md')
  git(workingDirectory, 'commit', '-q', '-m', 'Add notes')
  expect(Bun.spawnSync(['git', 'log', '-1', '--format=%an|%ae|%cn'], { cwd: workingDirectory }).stdout.toString()).toBe(
    'alice|1+alice@users.noreply.github.com|alice\n',
  )

  await create({ ...withAuthor({ name: 'bob', email: '2+bob@users.noreply.github.com' }), id: 'reauthored' })
  expect(configured('user.name')).toBe('bob\n')
  await create({ ...withAuthor({ name: 'eve\n', email: 'eve@example.com' }), id: 'unauthored' })
  expect(configured('user.name')).toBe('bob\n')
})

test('a launch continues its working branch when the remote has it, else builds it on its start branch when the remote has that, and starts from the base otherwise', async () => {
  const url = bareRepository('forked', { 'README.md': '# forked\n' })
  const pushed = join(directory, 'forked-pushed')
  git(directory, 'clone', '-q', url, pushed)
  git(pushed, 'checkout', '-q', '-b', 'spyria/fix-totals-1a2b3c')
  writeFileSync(join(pushed, 'totals.ts'), 'export const total = 2\n')
  git(pushed, 'add', 'totals.ts')
  git(pushed, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'Fix totals')
  git(pushed, 'push', '-q', 'origin', 'spyria/fix-totals-1a2b3c')
  const { create } = started()
  const checkedOut = async (name: string, branches: { working_branch: string; start_branch: string }) => {
    const { launch, workingDirectory } = launchIn(name, url)
    await create({ ...launch, repository: { ...launch.repository, ...branches } })
    const read = (...command: string[]) =>
      Bun.spawnSync(['git', ...command], { cwd: workingDirectory })
        .stdout.toString()
        .trim()
    return { branch: read('branch', '--show-current'), hasFix: existsSync(join(workingDirectory, 'totals.ts')), read }
  }

  const fork = await checkedOut('fork', {
    working_branch: 'spyria/fix-totals-fork-0b1c2d',
    start_branch: 'spyria/fix-totals-1a2b3c',
  })
  expect(fork).toMatchObject({ branch: 'spyria/fix-totals-fork-0b1c2d', hasFix: true })
  expect(fork.read('config', '--get', 'branch.spyria/fix-totals-fork-0b1c2d.remote')).toBe('')
  expect(
    await checkedOut('same', { working_branch: 'spyria/fix-totals-1a2b3c', start_branch: 'spyria/fix-totals-1a2b3c' }),
  ).toMatchObject({ branch: 'spyria/fix-totals-1a2b3c', hasFix: true })
  expect(
    await checkedOut('unpushed', {
      working_branch: 'spyria/other-fork-3c4d5e',
      start_branch: 'spyria/never-pushed-9f8e7d',
    }),
  ).toMatchObject({ branch: 'spyria/other-fork-3c4d5e', hasFix: false })
  expect(
    await checkedOut('chosen', {
      working_branch: 'spyria/fix-totals-1a2b3c',
      start_branch: 'spyria/other-chat-5e6f7a',
    }),
  ).toMatchObject({ branch: 'spyria/fix-totals-1a2b3c', hasFix: true })
})

const isAlive = (pid: number) => {
  const stat = `/proc/${pid}/stat`
  return existsSync(stat) && readFileSync(stat, 'utf8').split(') ')[1]?.[0] !== 'Z'
}

test('a setup script past its time limit is stopped with every process it started, and the notice gives the limit', async () => {
  const url = bareRepository('stuck', {
    '.spyria/setup.sh': 'echo downloading\nsleep 30 &\necho $! > sleep.pid\nwait\n',
  })
  const { open, create } = started({ setupTimeoutMilliseconds: 300 })
  const { launch, workingDirectory } = launchIn('stuck', url)
  const socket = open(await create(launch))
  await socket.until(kindOf('setup_failed'))
  expect(socket.events.filter(isSetup).at(-1)?.update).toMatchObject({
    status: 'failed',
    rawOutput: { formatted_output: 'downloading\n' },
  })
  expect(socket.events.filter(isSetup).at(-1)?.update.rawOutput).not.toHaveProperty('exit_code')
  expect(socket.events.find(kindOf('setup_failed'))?.update).toEqual({
    sessionUpdate: 'setup_failed',
    command: 'sh .spyria/setup.sh',
    timeoutMinutes: 0.005,
    output: 'downloading',
  })
  expect(isAlive(Number(readFileSync(join(workingDirectory, 'sleep.pid'), 'utf8')))).toBe(false)
})

test('a setup script that leaves a service running in the background ends when the script itself exits, and the service keeps running', async () => {
  const url = bareRepository('service', {
    '.spyria/setup.sh': 'sh -c "sleep 30" &\necho $! > service.pid\necho ready\n',
  })
  const { open, create } = started()
  const { launch, workingDirectory } = launchIn('service', url)
  const socket = open(await create(launch))
  await socket.until(setupEnded)
  expect(socket.events.filter(isSetup).at(-1)?.update.rawOutput).toEqual({ formatted_output: 'ready\n', exit_code: 0 })
  const servicePid = Number(readFileSync(join(workingDirectory, 'service.pid'), 'utf8'))
  expect(isAlive(servicePid)).toBe(true)
  process.kill(servicePid, 'SIGKILL')
})

test('a prompt sent while the setup script runs counts as running and reaches the agent once setup ends; Stop while it waits ends the turn without reaching the agent', async () => {
  const url = bareRepository('waiting', { '.spyria/setup.sh': 'sleep 0.3\necho ready\n' })
  const { call, open, create, prompt } = started()
  const { launch } = launchIn('waiting', url)
  const id = await create(launch)
  const socket = open(id)
  await prompt(id, 'hello')
  expect((await call('GET', `/api/conversations/${id}`)).body).toMatchObject({ execution_status: 'running' })
  await socket.until(kindOf('turn_end'))
  const setupEndIndex = socket.events.findIndex(setupEnded)
  expect(setupEndIndex).toBeGreaterThan(-1)
  expect(socket.events.findIndex(kindOf('agent_message_chunk'))).toBeGreaterThan(setupEndIndex)

  const stopped = await create({
    ...launch,
    workspace: { working_dir: join(directory, 'waiting-stopped') },
    id: 'stopped',
  })
  const stoppedSocket = open(stopped)
  await prompt(stopped, 'hello')
  expect((await call('POST', `/api/conversations/${stopped}/interrupt`, {})).status).toBe(200)
  await stoppedSocket.until(kindOf('turn_end'))
  expect(stoppedSocket.events.find(kindOf('turn_end'))?.update.stopReason).toBe('cancelled')
  expect(stoppedSocket.events.some(setupEnded)).toBe(false)
  await stoppedSocket.until(setupEnded)
  await prompt(stopped, 'again')
  await stoppedSocket.until(kindOf('turn_end'), 2)
  expect(textOf(stoppedSocket.events)).toStartWith('[t1] ')
})

test('a conversation created again while the setup script runs shows the running setup, its end and its notice, and its prompt waits for it', async () => {
  const url = bareRepository('recreated', { '.spyria/setup.sh': 'echo installing\nsleep 0.4\nexit 4\n' })
  const { call, open, create, prompt } = started()
  const { launch } = launchIn('recreated', url)
  const first = await create({ ...launch, id: 'first' })
  await open(first).until(isSetup)
  await call('DELETE', `/api/conversations/${first}`)
  const again = await create({ ...launch, id: 'again' })
  const socket = open(again)
  await prompt(again, 'hello')
  await socket.until(kindOf('turn_end'))
  expect(socket.events.find(isSetup)?.update).toMatchObject({ sessionUpdate: 'tool_call', status: 'in_progress' })
  expect(socket.events.filter(isSetup).at(-1)?.update).toMatchObject({ status: 'failed', rawOutput: { exit_code: 4 } })
  expect(socket.events.find(kindOf('setup_failed'))?.update).toMatchObject({ exitCode: 4 })
  expect(socket.events.findIndex(kindOf('agent_message_chunk'))).toBeGreaterThan(socket.events.findIndex(setupEnded))
  expect(socket.events.filter((event) => isSetup(event) && event.update.sessionUpdate === 'tool_call')).toHaveLength(1)
})

test('a restarted runtime runs the setup script again on its existing clone', async () => {
  const url = bareRepository('restarted', { '.spyria/setup.sh': 'echo run >> runs.txt\n' })
  const { launch, workingDirectory } = launchIn('restarted', url)
  for (const id of ['before-restart', 'after-restart']) {
    const { open, create } = started()
    await open(await create({ ...launch, id })).until(setupEnded)
  }
  expect(readFileSync(join(workingDirectory, 'runs.txt'), 'utf8')).toBe('run\nrun\n')
})

test('a setup command given with the repository runs instead of .spyria/setup.sh, and its step and notice name it', async () => {
  const url = bareRepository('configured', { '.spyria/setup.sh': 'echo from the file > from-file.txt\n' })
  const { open, create } = started()
  const { launch, workingDirectory } = launchIn('configured', url)
  const repository = { ...launch.repository, setup_command: 'echo configured > configured.txt && exit 5' }
  const socket = open(await create({ ...launch, repository }))
  await socket.until(kindOf('setup_failed'))
  expect(socket.events.find(isSetup)?.update).toMatchObject({ title: 'echo configured > configured.txt && exit 5' })
  expect(socket.events.find(kindOf('setup_failed'))?.update).toEqual({
    sessionUpdate: 'setup_failed',
    command: 'echo configured > configured.txt && exit 5',
    exitCode: 5,
    output: '',
  })
  expect(existsSync(join(workingDirectory, 'configured.txt'))).toBe(true)
  expect(existsSync(join(workingDirectory, 'from-file.txt'))).toBe(false)
})

test('a repository’s .spyria/setup.sh does not run on its own: only a setup command given with the repository runs', async () => {
  const url = bareRepository('unasked', { '.spyria/setup.sh': 'echo ran > ran.txt\n' })
  const { open, create } = started()
  const { launch, workingDirectory } = launchIn('unasked', url)
  const { setup_command: _, ...repository } = launch.repository
  const socket = open(await create({ ...launch, repository }))
  await socket.until(kindOf('workspace'))
  await Bun.sleep(300)
  expect(socket.events.some(isSetup)).toBe(false)
  expect(existsSync(join(workingDirectory, 'ran.txt'))).toBe(false)
})

const environmentIn = (file: string) =>
  Object.fromEntries(
    readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  )

test('what the setup installs reaches the agent, the checks and the merge hooks: the well-known tool directories, SPYRIA_PATH, SPYRIA_ENV and the package caches', async () => {
  const url = bareRepository('tools', {
    '.spyria/setup.sh': [
      'mkdir -p "$HOME/.local/bin" tools',
      `printf '#!/bin/sh\\necho from-local-bin\\n' > "$HOME/.local/bin/local-tool"`,
      `printf '#!/bin/sh\\necho from-spyria-path\\n' > tools/path-tool`,
      'chmod +x "$HOME/.local/bin/local-tool" tools/path-tool',
      'echo "$PWD/tools" >> "$SPYRIA_PATH"',
      'echo "GREETING=hello from setup" >> "$SPYRIA_ENV"',
      'local-tool > setup-saw.txt',
      `printf '#!/bin/sh\\nlocal-tool > hook-saw.txt\\n' > .git/hooks/pre-merge-commit`,
      'chmod +x .git/hooks/pre-merge-commit',
      'mkdir -p .git/info',
      `printf 'tools/\\nsetup-saw.txt\\nhook-saw.txt\\n' >> .git/info/exclude`,
    ].join('\n'),
  })
  const cache = join(directory, 'tools-cache')
  mkdirSync(cache)
  const home = join(stateDirectory, 'home')
  const { launch, workingDirectory, environmentFile } = launchIn('tools', url)
  const { call, open, create } = started({ workspaceDirectory: workingDirectory, packageCacheDirectory: cache })
  await open(await create(launch)).until(kindOf('session_started'))
  expect(readFileSync(join(workingDirectory, 'setup-saw.txt'), 'utf8')).toBe('from-local-bin\n')
  const adapterEnvironment = environmentIn(environmentFile)
  expect(adapterEnvironment.PATH).toStartWith(`${join(workingDirectory, 'tools')}:${join(home, '.local/bin')}:`)
  expect(adapterEnvironment).toMatchObject({
    HOME: home,
    GREETING: 'hello from setup',
    BUN_INSTALL_CACHE_DIR: join(cache, 'bun'),
  })
  expect(adapterEnvironment.SPYRIA_PATH).toBeUndefined()

  const command = 'local-tool && path-tool && echo "$GREETING"'
  await call('POST', '/api/workspace/checks', { checks: [{ name: 'Tools', command, timeout_minutes: 1 }] })
  const finished = async () => {
    for (const deadline = Date.now() + 10_000; Date.now() < deadline; await Bun.sleep(20)) {
      const { body } = await call('GET', '/api/workspace/checks')
      if (body.state === 'finished') return body
    }
    throw new Error('The checks did not finish')
  }
  expect((await finished()).results).toEqual([
    { name: 'Tools', command, exitCode: 0, output: 'from-local-bin\nfrom-spyria-path\nhello from setup' },
  ])

  const source = join(directory, 'tools-source')
  const revisionOf = (revision: string) =>
    Bun.spawnSync(['git', 'rev-parse', revision], { cwd: source }).stdout.toString().trim()
  const previousBase = revisionOf('main')
  writeFileSync(join(source, 'base.md'), 'base\n')
  git(source, 'add', '.')
  git(source, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'Base')
  const bundleFile = join(directory, 'tools-base.bundle')
  git(source, 'bundle', 'create', bundleFile, 'refs/heads/main', `^${previousBase}`)
  const bundle = readFileSync(bundleFile).toString('base64')
  const author = { name: 'Alice', email: 'alice@example.com' }
  expect(
    await call('POST', '/api/workspace/merge', { base: 'main', head: revisionOf('main'), bundle, author }),
  ).toEqual({ status: 200, body: { isUpToDate: false } })
  expect(readFileSync(join(workingDirectory, 'hook-saw.txt'), 'utf8')).toBe('from-local-bin\n')
})

test('while the setup script runs, a model switch is kept for the agent’s start, a restart has nothing to restart, and the conversation created again answers at once', async () => {
  const url = bareRepository('switching', { '.spyria/setup.sh': 'sleep 1\n' })
  const { call, open, create, prompt } = started()
  const { launch } = launchIn('switching', url)
  const id = await create({ ...launch, id: 'switching' })
  const startedAt = Date.now()
  expect((await call('POST', `/api/conversations/${id}/switch_acp_model`, { model: 'stub-large' })).status).toBe(200)
  expect((await call('POST', `/api/conversations/${id}/restart`, {})).body).toMatchObject({
    execution_status: 'starting',
  })
  expect((await call('POST', '/api/conversations', { ...launch, id })).body).toMatchObject({
    execution_status: 'starting',
  })
  expect(Date.now() - startedAt).toBeLessThan(800)
  const socket = open(id)
  await prompt(id, 'hello')
  await socket.until(kindOf('turn_end'))
  expect(textOf(socket.events)).toBe('[t1] Hello from the stub (model stub-large, mode bypassPermissions).')
})

test('a model switch whose request arrives during setup and whose body arrives after the agent started still switches the model', async () => {
  const url = bareRepository('late-switch', { '.spyria/setup.sh': 'sleep 0.3\n' })
  const { agent, open, create, prompt } = started()
  const { launch } = launchIn('late-switch', url)
  const id = await create({ ...launch, id: 'late-switch' })
  const socket = open(id)
  const body = JSON.stringify({ model: 'stub-large' })
  const answer = Promise.withResolvers<string>()
  let received = ''
  const connection = await Bun.connect({
    hostname: 'localhost',
    port: agent.port,
    socket: {
      data: (_, data) => {
        received += data.toString()
        if (received.includes('\r\n\r\n')) answer.resolve(received)
      },
    },
  })
  connection.write(
    [
      `POST /api/conversations/${id}/switch_acp_model HTTP/1.1`,
      `Host: localhost:${agent.port}`,
      'Content-Type: application/json',
      `X-Session-Api-Key: ${apiKey}`,
      `Content-Length: ${body.length}`,
      '',
      '',
    ].join('\r\n'),
  )
  await socket.until(kindOf('session_started'))
  connection.write(body)
  expect(await answer.promise).toStartWith('HTTP/1.1 200')
  connection.end()
  await prompt(id, 'hello')
  await socket.until(kindOf('turn_end'))
  expect(textOf(socket.events)).toBe('[t1] Hello from the stub (model stub-large, mode bypassPermissions).')
})

const preparedOf = async (call: ReturnType<typeof started>['call']) => {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; await Bun.sleep(10)) {
    const { body } = await call('GET', '/api/prepare')
    if (body.state !== 'preparing') return body
  }
  throw new Error('The runtime did not finish preparing')
}

const warmRepository = (name: string) => {
  const runs = join(directory, `${name}-setup-runs`)
  const url = bareRepository(name, {
    '.gitignore': 'node_modules\n',
    '.spyria/setup.sh': `echo run >> ${runs}\nmkdir -p node_modules && echo installed > node_modules/dependency\n`,
  })
  const pushCommit = (file: string) => {
    const pushed = join(directory, `${name}-pushed-${file}`)
    git(directory, 'clone', '-q', url, pushed)
    writeFileSync(join(pushed, file), 'changed\n')
    git(pushed, 'add', file)
    git(pushed, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', `Add ${file}`)
    git(pushed, 'push', '-q', 'origin', 'main')
  }
  return { url, runCount: () => (existsSync(runs) ? readFileSync(runs, 'utf8').split('\n').length - 1 : 0), pushCommit }
}

const warmAgent = (name: string, snapshot = join(directory, `${name}-no-snapshot`)) => {
  const workspaceDirectory = join(directory, `${name}-workspace`)
  const homeDirectory = join(directory, `${name}-home`)
  mkdirSync(homeDirectory, { recursive: true })
  return {
    ...started({ workspaceDirectory, homeDirectory, snapshotDirectory: snapshot }),
    workspaceDirectory,
    homeDirectory,
  }
}

const branchOf = (cwd: string) => Bun.spawnSync(['git', 'branch', '--show-current'], { cwd }).stdout.toString().trim()

test('a runtime prepared with no chat clones the default branch and runs the setup command; the chat that takes it gets its working branch and starts without running setup again', async () => {
  const { url, runCount } = warmRepository('warm')
  const { call, open, create, workspaceDirectory } = warmAgent('warm')
  expect((await call('GET', '/api/prepare')).status).toBe(404)
  const repository = { url, token, setup_command: 'sh .spyria/setup.sh' }
  expect(await call('POST', '/api/prepare', { repository })).toEqual({ status: 202, body: { state: 'preparing' } })
  expect(await preparedOf(call)).toEqual({ state: 'ready', branch: 'main', isRestored: false, isSetUp: true })
  expect((await call('POST', '/api/prepare', { repository })).body).toMatchObject({ state: 'ready' })
  expect(runCount()).toBe(1)
  expect(readFileSync(join(workspaceDirectory, '.git/config'), 'utf8')).not.toContain(token)

  const { launch } = launchIn('warm', url)
  const id = await create({ ...launch, workspace: { working_dir: workspaceDirectory } })
  const socket = open(id)
  await socket.until(kindOf('session_started'))
  expect(socket.events.some(isSetup)).toBe(false)
  expect(runCount()).toBe(1)
  expect(branchOf(workspaceDirectory)).toBe('spyria/fix-totals-1a2b3c')
  expect(readFileSync(join(workspaceDirectory, 'node_modules/dependency'), 'utf8')).toBe('installed\n')
})

test('a chat that takes a prepared runtime after its base moved checks out the latest base and runs setup again, as a step; a failed preparation setup runs again for the chat', async () => {
  const moved = warmRepository('moved')
  const movedAgent = warmAgent('moved')
  await movedAgent.call('POST', '/api/prepare', {
    repository: { url: moved.url, token, setup_command: 'sh .spyria/setup.sh' },
  })
  await preparedOf(movedAgent.call)
  moved.pushCommit('latest.txt')
  const { launch } = launchIn('moved', moved.url)
  const socket = movedAgent.open(
    await movedAgent.create({ ...launch, workspace: { working_dir: movedAgent.workspaceDirectory } }),
  )
  await socket.until(setupEnded)
  expect(moved.runCount()).toBe(2)
  expect(existsSync(join(movedAgent.workspaceDirectory, 'latest.txt'))).toBe(true)

  const failing = bareRepository('failing-prepare', { '.spyria/setup.sh': 'echo broken\nexit 4\n' })
  const failingAgent = warmAgent('failing-prepare')
  await failingAgent.call('POST', '/api/prepare', {
    repository: { url: failing, token, setup_command: 'sh .spyria/setup.sh' },
  })
  expect(await preparedOf(failingAgent.call)).toMatchObject({ state: 'ready', isSetUp: false })
  const failingSocket = failingAgent.open(
    await failingAgent.create({
      ...launchIn('failing-prepare', failing).launch,
      workspace: { working_dir: failingAgent.workspaceDirectory },
    }),
  )
  await failingSocket.until(kindOf('setup_failed'))

  const unreachable = warmAgent('unreachable')
  await unreachable.call('POST', '/api/prepare', { repository: { url: `file://${directory}/missing.git`, token } })
  expect(await preparedOf(unreachable.call)).toMatchObject({
    state: 'failed',
    failure: expect.stringContaining('The repository could not be cloned: '),
  })
})

test('a new runtime with a complete snapshot of its repository restores it, then checks out the latest base and runs setup; an incomplete snapshot is ignored and the repository is cloned', async () => {
  const { url, runCount, pushCommit } = warmRepository('restored')
  const source = warmAgent('restored-source')
  await source.call('POST', '/api/prepare', { repository: { url, token, setup_command: 'sh .spyria/setup.sh' } })
  await preparedOf(source.call)
  const snapshot = join(directory, 'restored-snapshot')
  mkdirSync(join(snapshot, 'home'), { recursive: true })
  git(directory, 'clone', '-q', '--no-hardlinks', source.workspaceDirectory, join(snapshot, 'project'))
  git(join(snapshot, 'project'), 'remote', 'set-url', 'origin', url)
  mkdirSync(join(snapshot, 'project/node_modules'))
  writeFileSync(join(snapshot, 'project/node_modules/dependency'), 'from the snapshot\n')
  writeFileSync(join(snapshot, 'home/installed-tool'), 'tool\n')
  pushCommit('after-snapshot.txt')

  const incomplete = warmAgent('incomplete', snapshot)
  await incomplete.create({
    ...launchIn('incomplete', url).launch,
    workspace: { working_dir: incomplete.workspaceDirectory },
  })
  expect(existsSync(join(incomplete.homeDirectory, 'installed-tool'))).toBe(false)

  writeFileSync(join(snapshot, 'complete'), '')
  const chat = warmAgent('restored-chat', snapshot)
  const socket = chat.open(
    await chat.create({
      ...launchIn('restored-chat', url).launch,
      workspace: { working_dir: chat.workspaceDirectory },
    }),
  )
  await socket.until(setupEnded)
  expect(branchOf(chat.workspaceDirectory)).toBe('spyria/fix-totals-1a2b3c')
  expect(existsSync(join(chat.workspaceDirectory, 'after-snapshot.txt'))).toBe(true)
  expect(readFileSync(join(chat.homeDirectory, 'installed-tool'), 'utf8')).toBe('tool\n')
  expect(readFileSync(join(chat.workspaceDirectory, 'node_modules/dependency'), 'utf8')).toBe('installed\n')

  const warm = warmAgent('restored-warm', snapshot)
  const runsBefore = runCount()
  await warm.call('POST', '/api/prepare', { repository: { url, token, setup_command: 'sh .spyria/setup.sh' } })
  expect(await preparedOf(warm.call)).toEqual({ state: 'ready', branch: 'main', isRestored: true, isSetUp: true })
  expect(existsSync(join(warm.workspaceDirectory, 'after-snapshot.txt'))).toBe(true)
  expect(runCount()).toBe(runsBefore + 1)
})

test('a chat’s existing clone is kept as it is, uncommitted edits included, even when its working branch is gone: only a prepared or restored clone is branched anew', async () => {
  const url = bareRepository('kept', { 'README.md': '# kept\n' })
  const { create } = started()
  const { launch, workingDirectory } = launchIn('kept', url)
  await create({ ...launch, id: 'first' })
  git(workingDirectory, 'checkout', '-q', '-b', 'renamed-by-the-agent')
  git(workingDirectory, 'branch', '-q', '-D', 'spyria/fix-totals-1a2b3c')
  writeFileSync(join(workingDirectory, 'README.md'), '# edited\n')
  await create({ ...launch, id: 'second' })
  expect(branchOf(workingDirectory)).toBe('renamed-by-the-agent')
  expect(readFileSync(join(workingDirectory, 'README.md'), 'utf8')).toBe('# edited\n')
})

const snapshotOf = (name: string, cloneSource: string, change: (project: string) => void, origin = cloneSource) => {
  const snapshot = join(directory, `${name}-snapshot`)
  const project = join(snapshot, 'project')
  mkdirSync(join(snapshot, 'home'), { recursive: true })
  git(directory, 'clone', '-q', '--no-hardlinks', cloneSource, project)
  git(project, 'remote', 'set-url', 'origin', origin)
  change(project)
  writeFileSync(join(snapshot, 'complete'), '')
  return snapshot
}

test('a clone that still awaits its working branch gets it on the next try: after a failed fetch of a restored snapshot, and after spyria-agent restarts between preparing and the chat', async () => {
  const { url } = warmRepository('retried')
  const source = warmAgent('retried-source')
  await source.call('POST', '/api/prepare', { repository: { url, token } })
  await preparedOf(source.call)
  const unreachable = `file://${directory}/unreachable.git`
  const snapshot = snapshotOf('retried', source.workspaceDirectory, () => {}, unreachable)

  const chat = warmAgent('retried-chat', snapshot)
  const chatLaunch = { ...launchIn('retried-chat', url).launch, workspace: { working_dir: chat.workspaceDirectory } }
  const failed = await chat.call('POST', '/api/conversations', { ...chatLaunch, id: 'unreachable' })
  expect(String(failed.body.error)).toStartWith('The base branch could not be fetched: ')
  git(chat.workspaceDirectory, 'remote', 'set-url', 'origin', url)
  await chat.create({ ...chatLaunch, id: 'reachable' })
  expect(branchOf(chat.workspaceDirectory)).toBe('spyria/fix-totals-1a2b3c')

  source.agent.stop()
  const restarted = started({
    workspaceDirectory: source.workspaceDirectory,
    homeDirectory: source.homeDirectory,
    snapshotDirectory: join(directory, 'retried-no-snapshot'),
  })
  await restarted.create({
    ...launchIn('retried-source', url).launch,
    workspace: { working_dir: source.workspaceDirectory },
  })
  expect(branchOf(source.workspaceDirectory)).toBe('spyria/fix-totals-1a2b3c')
})

test('a fork that takes a prepared clone starts from the base when its start branch is gone from the remote, even if the clone still holds an old copy of it', async () => {
  const { url } = warmRepository('stale-fork')
  const prepared = warmAgent('stale-fork')
  await prepared.call('POST', '/api/prepare', { repository: { url, token } })
  await preparedOf(prepared.call)
  const cwd = prepared.workspaceDirectory
  writeFileSync(join(cwd, 'old-work.txt'), 'old\n')
  git(cwd, 'add', 'old-work.txt')
  git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'Old work')
  git(cwd, 'update-ref', 'refs/remotes/origin/spyria/deleted-1a2b3c', 'HEAD')
  git(cwd, 'reset', '-q', '--hard', 'HEAD~1')
  const { launch } = launchIn('stale-fork', url)
  await prepared.create({
    ...launch,
    workspace: { working_dir: cwd },
    repository: { ...launch.repository, working_branch: 'spyria/fork-4d5e6f', start_branch: 'spyria/deleted-1a2b3c' },
  })
  expect(branchOf(cwd)).toBe('spyria/fork-4d5e6f')
  expect(existsSync(join(cwd, 'old-work.txt'))).toBe(false)
})

test('a runtime prepared from a snapshot taken before the default branch was renamed follows the remote’s default branch', async () => {
  const { url } = warmRepository('renamed-default')
  const snapshot = snapshotOf('renamed-default', url, (project) => {
    git(project, 'checkout', '-q', '-b', 'master')
    git(project, 'update-ref', 'refs/remotes/origin/master', 'HEAD')
    git(project, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/master')
    git(project, 'branch', '-q', '-D', 'main')
  })
  const warm = warmAgent('renamed-default-warm', snapshot)
  await warm.call('POST', '/api/prepare', { repository: { url, token } })
  expect(await preparedOf(warm.call)).toMatchObject({ state: 'ready', branch: 'main', isRestored: true })
  expect(branchOf(warm.workspaceDirectory)).toBe('main')
})

test('a runtime whose snapshot cannot be brought up to date clones the repository afresh', async () => {
  const { url } = warmRepository('broken-snapshot')
  const snapshot = snapshotOf('broken-snapshot', url, (project) => rmSync(join(project, '.git', 'HEAD')))
  const warm = warmAgent('broken-snapshot-warm', snapshot)
  await warm.call('POST', '/api/prepare', { repository: { url, token } })
  expect(await preparedOf(warm.call)).toMatchObject({ state: 'ready', branch: 'main', isRestored: false })
  expect(branchOf(warm.workspaceDirectory)).toBe('main')
})
