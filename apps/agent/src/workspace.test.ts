import { afterAll, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAgentTestbed } from './testing.ts'

const { started } = createAgentTestbed()
const directory = mkdtempSync(join(tmpdir(), 'spyria-agent-workspace-'))
afterAll(() => rmSync(directory, { recursive: true, force: true }))

const git = (cwd: string, ...command: string[]) => {
  const result = Bun.spawnSync(
    ['git', '-c', 'init.defaultBranch=main', '-c', 'user.name=Agent', '-c', 'user.email=agent@example.com', ...command],
    { cwd, stderr: 'pipe' },
  )
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
}
const write = (root: string, files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), content)
  }
}

const source = join(directory, 'source')
write(source, { 'README.md': '# app\n', 'src/app.ts': 'export const total = 1\n', '.gitignore': 'node_modules/\n' })
git(source, 'init', '-q')
git(source, 'add', '.')
git(source, 'commit', '-q', '-m', 'Initial commit')
const workspace = join(directory, 'workspace')
git(directory, 'clone', '-q', source, workspace)
git(workspace, 'checkout', '-q', '-b', 'spyria/work')
write(directory, { 'secret.txt': 'outside' })

const read = async (path: string, key?: string) => {
  const { call } = started({ workspaceDirectory: workspace })
  return call('GET', path, undefined, key)
}

test('the tree lists one directory, folders first, without .git and ignored files; reads need the session key', async () => {
  write(workspace, { 'node_modules/left-pad/index.js': '', 'src/util/math.ts': '' })
  expect((await read('/api/workspace/tree')).body).toEqual({
    entries: [
      { name: 'src', path: 'src', isFolder: true },
      { name: '.gitignore', path: '.gitignore', isFolder: false },
      { name: 'README.md', path: 'README.md', isFolder: false },
    ],
    truncated: false,
  })
  expect((await read('/api/workspace/tree?path=src')).body.entries).toEqual([
    { name: 'util', path: 'src/util', isFolder: true },
    { name: 'app.ts', path: 'src/app.ts', isFolder: false },
  ])
  expect((await read('/api/workspace/tree?path=..')).body).toEqual({ entries: [], truncated: false })
  expect((await read('/api/workspace/tree', 'wrong-key')).status).toBe(401)
})

test('a large directory is capped with a truncated mark', async () => {
  write(workspace, Object.fromEntries(Array.from({ length: 501 }, (_, index) => [`many/file-${index}.txt`, ''])))
  const { body } = await read('/api/workspace/tree?path=many')
  expect(body.truncated).toBe(true)
  expect((body.entries as unknown[]).length).toBe(500)
})

test('a file read returns its text, refuses paths outside the workspace and marks binary and truncated files', async () => {
  expect((await read('/api/workspace/file?path=src/app.ts')).body).toEqual({
    content: 'export const total = 1\n',
    isBinary: false,
    truncated: false,
  })
  symlinkSync(join(directory, 'secret.txt'), join(workspace, 'escape.txt'))
  for (const path of ['../secret.txt', 'escape.txt', '/etc/hosts', 'missing.txt'])
    expect((await read(`/api/workspace/file?path=${encodeURIComponent(path)}`)).status).toBe(404)
  writeFileSync(join(workspace, 'image.bin'), Buffer.from([137, 80, 0, 1]))
  expect((await read('/api/workspace/file?path=image.bin')).body).toEqual({
    content: '',
    isBinary: true,
    truncated: false,
  })
  writeFileSync(join(workspace, 'large.txt'), 'x'.repeat(300_000))
  const large = (await read('/api/workspace/file?path=large.txt')).body
  expect(large.truncated).toBe(true)
  expect(String(large.content).length).toBe(256_000)
})

test('a media read returns the whole file in base64 by relative or absolute path, only inside the workspace and up to 20 MB', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2])
  write(workspace, { 'out/chart.png': '' })
  writeFileSync(join(workspace, 'out/chart.png'), png)
  for (const path of ['out/chart.png', join(workspace, 'out/chart.png')])
    expect((await read(`/api/workspace/media?path=${encodeURIComponent(path)}`)).body).toEqual({
      content: png.toString('base64'),
    })
  if (!existsSync(join(workspace, 'escape.txt')))
    symlinkSync(join(directory, 'secret.txt'), join(workspace, 'escape.txt'))
  for (const path of ['../secret.txt', 'escape.txt', '/etc/hosts', 'missing.png', 'out'])
    expect((await read(`/api/workspace/media?path=${encodeURIComponent(path)}`)).status).toBe(404)
  writeFileSync(join(workspace, 'huge.mp4'), Buffer.alloc(20 * 1024 * 1024 + 1))
  expect((await read('/api/workspace/media?path=huge.mp4')).status).toBe(413)
})

test('changes are the diff against the base branch, and apart the files not staged, deleted ones included, and the staged ones, without ignored files', async () => {
  const changes = join(directory, 'changes')
  git(directory, 'clone', '-q', source, changes)
  git(changes, 'checkout', '-q', '-b', 'spyria/fix')
  write(changes, { 'src/app.ts': 'export const total = 2\n', 'notes.txt': 'notes\n' })
  git(changes, 'add', '.')
  git(changes, 'commit', '-q', '-m', 'Fix the total')
  write(changes, { 'README.md': '# app\nFixed.\n' })
  git(changes, 'add', 'README.md')
  write(changes, { 'README.md': '# app\nFixed twice.\n', 'src/new.ts': 'export {}\n', 'node_modules/x.js': '' })
  rmSync(join(changes, 'notes.txt'))
  const { call } = started({ workspaceDirectory: changes })
  const { body } = await call('GET', '/api/workspace/changes?base=main')
  expect(body.files).toBe('M\0README.md\0M\0src/app.ts\0A\0src/new.ts\0')
  const pathsOf = (text: unknown) => [...String(text).matchAll(/^diff --git a\/(\S+)/gm)].map(([, path]) => path)
  expect(pathsOf(body.unstaged)).toEqual(['README.md', 'notes.txt', 'src/new.ts'])
  expect(String(body.unstaged)).toContain('-Fixed.\n+Fixed twice.')
  expect(String(body.unstaged)).toContain('deleted file mode 100644')
  expect(pathsOf(body.staged)).toEqual(['README.md'])
  expect(String(body.staged)).toContain('+Fixed.')
  expect(body).toMatchObject({ truncated: false, cut: [] })
  const status = Bun.spawnSync(['git', 'status', '--porcelain'], { cwd: changes }).stdout.toString()
  expect(status).toContain('?? src/new.ts')
  expect(status).toContain(' D notes.txt')
  for (const base of ['missing', '--output=x', ''])
    expect((await call('GET', `/api/workspace/changes?base=${encodeURIComponent(base)}`)).body).toEqual({
      files: '',
      unstaged: '',
      staged: '',
      truncated: false,
      cut: [],
    })
})

test('a file edited to the same size in the second its checkout wrote the index still shows as modified', async () => {
  const racy = join(directory, 'racy')
  git(directory, 'clone', '-q', source, racy)
  git(racy, 'checkout', '-q', '-b', 'spyria/racy')
  write(racy, { 'src/app.ts': 'export const total = 2\n' })
  const { mtime } = statSync(join(racy, '.git', 'index'))
  utimesSync(join(racy, 'src/app.ts'), mtime, mtime)
  const justPastTheIndexSecond = Math.floor(mtime.getTime() / 1000) * 1000 + 1010
  await Bun.sleep(justPastTheIndexSecond - Date.now())
  const { call } = started({ workspaceDirectory: racy })
  const { body } = await call('GET', '/api/workspace/changes?base=main')
  expect(body.files).toBe('M\0src/app.ts\0')
})

test('a changes or commits read whose git diff or log fails answers an error, not an empty one a snapshot would keep', async () => {
  const broken = join(directory, 'broken')
  git(directory, 'clone', '-q', source, broken)
  git(broken, 'checkout', '-q', '-b', 'spyria/broken')
  write(broken, { 'src/lost.ts': 'export const lost = true\n' })
  git(broken, 'add', 'src/lost.ts')
  git(broken, 'commit', '-q', '-m', 'Add a file whose blob goes missing')
  const blob = Bun.spawnSync(['git', 'rev-parse', 'HEAD:src/lost.ts'], { cwd: broken }).stdout.toString().trim()
  rmSync(join(broken, '.git', 'objects', blob.slice(0, 2), blob.slice(2)))
  const { call } = started({ workspaceDirectory: broken })
  expect(await call('GET', '/api/workspace/commits?base=main')).toMatchObject({
    status: 502,
    body: { error: 'spyria-agent failed' },
  })
  writeFileSync(join(broken, '.git', 'index'), 'not an index')
  expect(await call('GET', '/api/workspace/changes?base=main')).toMatchObject({
    status: 502,
    body: { error: 'spyria-agent failed' },
  })
})

test('commits are the log since the base with each body and each patch, a merge showing only how its conflicts were resolved, all separated by a character no message or text file holds', async () => {
  const commits = join(directory, 'commits')
  git(directory, 'clone', '-q', source, commits)
  git(commits, 'checkout', '-q', '-b', 'other')
  write(commits, { 'README.md': '# other\n' })
  git(commits, 'commit', '-q', '-am', 'Rename on other')
  git(commits, 'checkout', '-q', '-b', 'spyria/log', 'origin/main')
  write(commits, { 'README.md': '# log\n', 'fixture.txt': 'x\x1ey\x1fz\n' })
  git(commits, 'add', '.')
  git(commits, 'commit', '-q', '-m', 'Rename \x1f here', '-m', 'Body with \x1e and \x1f inside.')
  expect(() => git(commits, 'merge', '-q', 'other')).toThrow()
  write(commits, { 'README.md': '# resolved\n' })
  git(commits, 'commit', '-q', '-am', 'Merge other')
  const { call } = started({ workspaceDirectory: commits })
  const { body } = await call('GET', '/api/workspace/commits?base=main')
  const fields = String(body.log).split('\0')
  expect(fields.length).toBe(16)
  expect([0, 5, 10].map((start) => fields.slice(start + 1, start + 3))).toEqual([
    ['Merge other', 'Agent'],
    ['Rename \x1f here', 'Agent'],
    ['Rename on other', 'Agent'],
  ])
  expect(fields[9]).toBe('Body with \x1e and \x1f inside.\n')
  const records = String(body.commitPatches).split('\0').slice(1)
  expect(records.map((record) => record.slice(0, 40))).toEqual([0, 5, 10].map((start) => fields[start] ?? ''))
  const [merge = '', renamed = ''] = records
  expect(merge).toContain('diff --git a/README.md b/README.md')
  expect(merge).toContain('+# resolved')
  expect(merge).not.toContain('fixture.txt')
  expect(renamed).toContain('+x\x1ey\x1fz')
  expect(body).toMatchObject({ hasMoreCommits: false, truncated: false, cut: [] })
  expect((await call('GET', '/api/workspace/commits?base=missing')).body).toEqual({
    log: '',
    commitPatches: '',
    hasMoreCommits: false,
    truncated: false,
    cut: [],
  })
})

test('the changes diff with the histogram algorithm, so a function moved above another reads as one added block', async () => {
  const moved = join(directory, 'moved')
  git(directory, 'clone', '-q', source, moved)
  git(moved, 'checkout', '-q', '-b', 'spyria/moved')
  const frobnitz = [
    '// Frobs foo heartily',
    'int frobnitz(int foo)',
    '{',
    '    int i;',
    '    for(i = 0; i < 10; i++)',
    '    {',
    '        printf("%d\\n", foo);',
    '    }',
    '}',
  ]
  const fact = [
    'int fact(int n)',
    '{',
    '    if(n > 1)',
    '    {',
    '        return fact(n-1) * n;',
    '    }',
    '    return 1;',
    '}',
  ]
  const fib = [
    'int fib(int n)',
    '{',
    '    if(n > 2)',
    '    {',
    '        return fib(n-1) + fib(n-2);',
    '    }',
    '    return 1;',
    '}',
  ]
  const main = (call: string) => ['int main(int argc, char **argv)', '{', `    frobnitz(${call}(10));`, '}']
  const fileOf = (...blocks: string[][]) =>
    `${['#include <stdio.h>', ...blocks.flatMap((block) => ['', ...block])].join('\n')}\n`
  write(moved, { 'src/main.c': fileOf(frobnitz, fact, main('fact')) })
  git(moved, 'add', '.')
  git(moved, 'commit', '-q', '-m', 'Add main')
  write(moved, { 'src/main.c': fileOf(fib, frobnitz, main('fib')) })
  const { call } = started({ workspaceDirectory: moved })
  const { body } = await call('GET', '/api/workspace/changes?base=main')
  expect(String(body.unstaged)).toContain(
    ` #include <stdio.h>\n \n${fib.map((line) => `+${line}`).join('\n')}\n+\n // Frobs`,
  )
})

test('a diff longer than 400,000 characters is cut there, naming the parts cut', async () => {
  const large = join(directory, 'large')
  git(directory, 'clone', '-q', source, large)
  git(large, 'checkout', '-q', '-b', 'spyria/large')
  write(large, { 'big.txt': 'line\n'.repeat(100_000) })
  const { call } = started({ workspaceDirectory: large })
  const { body } = await call('GET', '/api/workspace/changes?base=main')
  expect(body.files).toBe('A\0big.txt\0')
  expect(String(body.unstaged).length).toBe(400_000)
  expect(body).toMatchObject({ staged: '', truncated: true, cut: ['unstaged'] })
})

test('a bundle carries the working branch from a prerequisite the remote has, or whole when none; it holds no credential and refuses bad requests', async () => {
  const bundled = join(directory, 'bundled')
  git(directory, 'clone', '-q', source, bundled)
  git(bundled, 'checkout', '-q', '-b', 'spyria/bundle')
  write(bundled, { 'src/app.ts': 'export const total = 2\n' })
  git(bundled, 'commit', '-q', '-am', 'Fix the total')
  const base = Bun.spawnSync(['git', 'rev-parse', 'main'], { cwd: bundled }).stdout.toString().trim()
  const tip = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: bundled }).stdout.toString().trim()
  const { call } = started({ workspaceDirectory: bundled })
  const headsOf = async (prerequisite: string | null) => {
    const { status, body } = await call('POST', '/api/workspace/bundle', { branch: 'spyria/bundle', prerequisite })
    expect(status).toBe(200)
    const file = join(directory, `bundle-${prerequisite ?? 'whole'}`)
    writeFileSync(file, Buffer.from(String(body.bundle), 'base64'))
    return Bun.spawnSync(['git', 'bundle', 'list-heads', file]).stdout.toString()
  }
  expect(await headsOf(base)).toBe(`${tip} refs/heads/spyria/bundle\n`)
  const verified = Bun.spawnSync(['git', 'bundle', 'verify', join(directory, `bundle-${base}`)], { cwd: source })
  expect(verified.stderr.toString()).toContain(base)
  expect(await headsOf(null)).toBe(`${tip} refs/heads/spyria/bundle\n`)
  expect(await headsOf('0'.repeat(40))).toBe(`${tip} refs/heads/spyria/bundle\n`)
  expect((await call('POST', '/api/workspace/bundle', { branch: 'spyria/bundle', prerequisite: tip })).body).toEqual({
    bundle: '',
  })
  for (const request of [
    { branch: '--all', prerequisite: null },
    { branch: 'spyria/bundle', prerequisite: 'HEAD~1' },
  ])
    expect(await call('POST', '/api/workspace/bundle', request)).toEqual({
      status: 422,
      body: { error: 'The bundle request is not valid' },
    })
  expect((await call('POST', '/api/workspace/bundle', { branch: 'spyria/missing', prerequisite: null })).body).toEqual({
    error: 'The branch spyria/missing has no commit in the runtime',
  })
})

test('a bundle over 12 MB is refused with the push-from-your-machine reason, so its frame stays far under the host limit', async () => {
  const heavy = join(directory, 'heavy')
  git(directory, 'clone', '-q', source, heavy)
  git(heavy, 'checkout', '-q', '-b', 'spyria/heavy')
  writeFileSync(join(heavy, 'data.bin'), crypto.getRandomValues(new Uint8Array(12_100_000)))
  git(heavy, 'add', 'data.bin')
  git(heavy, 'commit', '-q', '-m', 'Add data')
  const base = Bun.spawnSync(['git', 'rev-parse', 'main'], { cwd: heavy }).stdout.toString().trim()
  const { call } = started({ workspaceDirectory: heavy })
  expect((await call('POST', '/api/workspace/bundle', { branch: 'spyria/heavy', prerequisite: base })).body).toEqual({
    error: 'The new commits weigh more than 12 MB; push them from your machine',
  })
})

test('a bundle leaves out the history the runtime fetched from GitHub, even when the base moved on to a commit the runtime never saw', async () => {
  const heavyBase = join(directory, 'heavy-base')
  git(directory, 'clone', '-q', source, heavyBase)
  writeFileSync(join(heavyBase, 'data.bin'), crypto.getRandomValues(new Uint8Array(12_100_000)))
  git(heavyBase, 'add', 'data.bin')
  git(heavyBase, 'commit', '-q', '-m', 'Add data')
  const runtime = join(directory, 'heavy-base-runtime')
  git(directory, 'clone', '-q', heavyBase, runtime)
  git(runtime, 'checkout', '-q', '-b', 'spyria/light')
  writeFileSync(join(runtime, 'light.txt'), 'light')
  git(runtime, 'add', 'light.txt')
  git(runtime, 'commit', '-q', '-m', 'Add light')
  const { call } = started({ workspaceDirectory: runtime })
  const prerequisitesOf = async (branch: string) => {
    const { status, body } = await call('POST', '/api/workspace/bundle', { branch, prerequisite: 'f'.repeat(40) })
    expect({ status, error: body.error }).toEqual({ status: 200, error: undefined })
    const file = join(directory, `${branch.replace('/', '-')}.bundle`)
    writeFileSync(file, Buffer.from(String(body.bundle), 'base64'))
    expect(statSync(file).size).toBeLessThan(10_000)
    return Bun.spawnSync(['git', 'bundle', 'verify', file], { cwd: runtime }).stdout.toString()
  }
  expect(await prerequisitesOf('spyria/light')).toContain(revisionOf(runtime, 'main'))
})

const author = { name: 'Alice', email: 'alice@example.com' }
const revisionOf = (cwd: string, revision: string) =>
  Bun.spawnSync(['git', 'rev-parse', revision], { cwd }).stdout.toString().trim()
const outputOf = (cwd: string, ...command: string[]) => Bun.spawnSync(['git', ...command], { cwd }).stdout.toString()
const baseBundleOf = (upstream: string, prerequisite?: string) => {
  const file = join(directory, `base-${crypto.randomUUID()}.bundle`)
  git(upstream, 'bundle', 'create', file, 'refs/heads/main', ...(prerequisite ? [`^${prerequisite}`] : []))
  return Bun.file(file)
    .bytes()
    .then((bytes) => Buffer.from(bytes).toString('base64'))
}
const workingCopyOf = (name: string, upstream: string) => {
  const copy = join(directory, name)
  git(directory, 'clone', '-q', upstream, copy)
  git(copy, 'checkout', '-q', '-b', `spyria/${name}`)
  return copy
}

test('the status counts commits against the base and the pushed head, uncommitted files and the last push time', async () => {
  const copy = workingCopyOf('status', source)
  write(copy, { 'src/app.ts': 'export const total = 2\n' })
  git(copy, 'commit', '-q', '-am', 'Fix the total')
  const { call } = started({ workspaceDirectory: copy })
  expect((await call('GET', '/api/workspace/status?base=main')).body).toEqual({
    head: revisionOf(copy, 'HEAD'),
    baseHead: revisionOf(source, 'main'),
    aheadOfBase: 1,
    behindBase: 0,
    uncommitted: 0,
  })
  expect(await call('POST', '/api/workspace/pushed', { head: revisionOf(copy, 'HEAD') })).toEqual({
    status: 200,
    body: {},
  })
  write(copy, { 'src/app.ts': 'export const total = 3\n' })
  git(copy, 'commit', '-q', '-am', 'Raise the total')
  write(copy, { 'README.md': '# app 2\n', 'docs/new.md': 'new\n' })
  const { body } = await call('GET', '/api/workspace/status?base=main')
  expect(body).toMatchObject({ aheadOfBase: 2, behindBase: 0, aheadOfPushed: 1, behindPushed: 0, uncommitted: 2 })
  expect(Date.now() - Date.parse(String(body.pushedAt))).toBeLessThan(60_000)
  expect((await call('GET', '/api/workspace/status?base=--all')).body).toEqual({
    head: revisionOf(copy, 'HEAD'),
    aheadOfPushed: 1,
    behindPushed: 0,
    pushedAt: body.pushedAt,
    uncommitted: 2,
  })
  for (const head of ['HEAD', '0'.repeat(40)])
    expect((await call('POST', '/api/workspace/pushed', { head })).status).toBe(422)
})

test('status, changes and commits reads never rewrite the index, so they hold no lock a commit in the runtime needs', async () => {
  const copy = workingCopyOf('lock-free', source)
  const index = join(copy, '.git', 'index')
  const indexBefore = readFileSync(index)
  const later = new Date(statSync(index).mtimeMs + 5_000)
  utimesSync(join(copy, 'src/app.ts'), later, later)
  const { call } = started({ workspaceDirectory: copy })
  for (const path of ['status', 'changes', 'commits'])
    expect((await call('GET', `/api/workspace/${path}?base=main`)).status).toBe(200)
  expect(readFileSync(index).equals(indexBefore)).toBe(true)
})

test('an update fetches the base from a thin bundle into refs/spyria/base only and merges it with a merge commit', async () => {
  const upstream = workingCopyOf('upstream-merge', source)
  git(upstream, 'checkout', '-q', 'main')
  const copy = workingCopyOf('merge', upstream)
  write(copy, { 'src/app.ts': 'export const total = 2\n' })
  git(copy, 'commit', '-q', '-am', 'Fix the total')
  const previousBase = revisionOf(upstream, 'main')
  write(upstream, { 'docs/base.md': 'from base\n' })
  git(upstream, 'add', '.')
  git(upstream, 'commit', '-q', '-m', 'Add base docs')
  const head = revisionOf(upstream, 'main')
  const branchesBefore = outputOf(
    copy,
    'for-each-ref',
    '--format=%(refname) %(objectname)',
    'refs/heads',
    'refs/remotes',
  )
  const { call } = started({ workspaceDirectory: copy })
  const bundle = await baseBundleOf(upstream, previousBase)
  expect((await call('GET', '/api/workspace/status?base=main')).body).toMatchObject({ baseHead: previousBase })
  write(copy, { 'scratch.txt': 'dirty\n' })
  expect((await call('POST', '/api/workspace/merge', { base: 'main', head, bundle, author })).body).toEqual({
    error: 'Commit the uncommitted changes before updating from base',
  })
  rmSync(join(copy, 'scratch.txt'))
  expect(await call('POST', '/api/workspace/merge', { base: 'main', head, bundle, author })).toEqual({
    status: 200,
    body: { isUpToDate: false },
  })
  expect(outputOf(copy, 'log', '-1', '--format=%s|%an|%P')).toBe(
    `Merge branch 'main' into spyria/merge|Alice|${revisionOf(copy, 'HEAD~1')} ${head}\n`,
  )
  expect(revisionOf(copy, 'refs/spyria/base')).toBe(head)
  expect(outputOf(copy, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/remotes')).toBe(
    branchesBefore.replace(/refs\/heads\/spyria\/merge \w+/, `refs/heads/spyria/merge ${revisionOf(copy, 'HEAD')}`),
  )
  expect((await call('GET', '/api/workspace/status?base=main')).body).toMatchObject({
    baseHead: head,
    aheadOfBase: 2,
    behindBase: 0,
  })
  expect(String((await call('GET', '/api/workspace/changes?base=main')).body.files)).not.toContain('docs/base.md')
  expect((await call('POST', '/api/workspace/merge', { base: 'main', head, bundle: '', author })).body).toEqual({
    isUpToDate: true,
  })
})

test('a new branch starts from the fetched base once every commit is pushed, keeping the old branch, and refuses unpushed commits, changes and invalid requests', async () => {
  const upstream = workingCopyOf('upstream-branch', source)
  git(upstream, 'checkout', '-q', 'main')
  const copy = workingCopyOf('next-branch', upstream)
  write(copy, { 'src/app.ts': 'export const total = 2\n' })
  git(copy, 'commit', '-q', '-am', 'Fix the total')
  const merged = revisionOf(copy, 'HEAD')
  const previousBase = revisionOf(upstream, 'main')
  write(upstream, { 'src/app.ts': 'export const total = 2\n' })
  git(upstream, 'commit', '-q', '-am', 'Fix the total (#12)')
  const head = revisionOf(upstream, 'main')
  const bundle = await baseBundleOf(upstream, previousBase)
  const { call } = started({ workspaceDirectory: copy })
  const request = { base: 'main', head, bundle, branch: 'spyria/timings-0d3c9a' }
  expect((await call('POST', '/api/workspace/branch', request)).body).toEqual({
    error: '1 commit of this branch is in no pull request: open a pull request for it or drop it first',
  })
  expect((await call('POST', '/api/workspace/pushed', { head: merged })).status).toBe(200)
  write(copy, { 'scratch.txt': 'dirty\n' })
  expect((await call('POST', '/api/workspace/branch', request)).body).toEqual({
    error: 'Commit or drop the uncommitted changes before starting a new branch',
  })
  rmSync(join(copy, 'scratch.txt'))
  for (const invalid of [
    { ...request, branch: '../main' },
    { ...request, branch: 3 },
    { ...request, head: 'HEAD' },
  ])
    expect((await call('POST', '/api/workspace/branch', invalid)).status).toBe(422)
  expect(await call('POST', '/api/workspace/branch', request)).toEqual({
    status: 200,
    body: { branch: 'spyria/timings-0d3c9a', head },
  })
  expect(outputOf(copy, 'branch', '--show-current')).toBe('spyria/timings-0d3c9a\n')
  expect(revisionOf(copy, 'HEAD')).toBe(head)
  expect(revisionOf(copy, 'spyria/next-branch')).toBe(merged)
  expect((await call('GET', '/api/workspace/status?base=main')).body).toEqual({
    head,
    baseHead: head,
    aheadOfBase: 0,
    behindBase: 0,
    uncommitted: 0,
  })
  expect((await call('POST', '/api/workspace/branch', request)).body).toMatchObject({
    error: expect.stringContaining('The branch spyria/timings-0d3c9a could not be started'),
  })
})

test('a conflicting update is aborted, leaving the working copy clean, and names the conflicting paths', async () => {
  const upstream = workingCopyOf('upstream-conflict', source)
  git(upstream, 'checkout', '-q', 'main')
  const copy = workingCopyOf('conflict', upstream)
  write(copy, { 'src/app.ts': 'export const total = 2\n' })
  git(copy, 'commit', '-q', '-am', 'Fix the total')
  write(upstream, { 'src/app.ts': 'export const total = 3\n' })
  git(upstream, 'commit', '-q', '-am', 'Raise the total on main')
  const head = revisionOf(upstream, 'main')
  const before = revisionOf(copy, 'HEAD')
  const { call } = started({ workspaceDirectory: copy })
  const bundle = await baseBundleOf(upstream)
  expect(await call('POST', '/api/workspace/merge', { base: 'main', head, bundle, author })).toEqual({
    status: 200,
    body: { conflicts: ['src/app.ts'] },
  })
  expect(revisionOf(copy, 'HEAD')).toBe(before)
  expect(outputOf(copy, 'status', '--porcelain')).toBe('')
  expect(existsSync(join(copy, '.git/MERGE_HEAD'))).toBe(false)
})

test('an update refuses a bundle carrying other refs, a mismatched head and invalid requests', async () => {
  const upstream = workingCopyOf('upstream-refused', source)
  git(upstream, 'checkout', '-q', 'main')
  const copy = workingCopyOf('refused', upstream)
  const previousBase = revisionOf(upstream, 'main')
  write(upstream, { 'docs/base.md': 'from base\n' })
  git(upstream, 'add', '.')
  git(upstream, 'commit', '-q', '-m', 'Add base docs')
  const head = revisionOf(upstream, 'main')
  const otherRefs = join(directory, 'other-refs.bundle')
  git(upstream, 'bundle', 'create', otherRefs, 'refs/heads/main', 'refs/heads/spyria/upstream-refused')
  const otherBundle = Buffer.from(await Bun.file(otherRefs).bytes()).toString('base64')
  const { call } = started({ workspaceDirectory: copy })
  for (const request of [
    { base: 'main', head, bundle: otherBundle, author },
    { base: 'main', head: previousBase, bundle: await baseBundleOf(upstream), author },
    { base: 'main', head: '0'.repeat(40), bundle: '', author },
  ])
    expect((await call('POST', '/api/workspace/merge', request)).body).toEqual({
      error: 'The base branch main could not be read from the bundle',
    })
  expect(Bun.spawnSync(['git', 'rev-parse', '--verify', '--quiet', 'refs/spyria/base'], { cwd: copy }).exitCode).toBe(1)
  for (const request of [
    { base: '--all', head, bundle: '', author },
    { base: 'main', head: 'HEAD', bundle: '', author },
    { base: 'main', head, author },
    { base: 'main', head, bundle: '', author: { name: 'Alice', email: '' } },
    { base: 'main', head, bundle: '', author: { name: 'Alice', email: 'alice@example.com>\nevil' } },
  ])
    expect(await call('POST', '/api/workspace/merge', request)).toEqual({
      status: 422,
      body: { error: 'The update request is not valid' },
    })
})

test('a fetch stores one branch from its bundle as origin/<branch> without touching the working branch, and refuses other refs and invalid requests', async () => {
  const upstream = workingCopyOf('upstream-fetch', source)
  write(upstream, { 'docs/feature.md': 'feature\n' })
  git(upstream, 'add', '.')
  git(upstream, 'commit', '-q', '-m', 'Add the feature docs')
  const head = revisionOf(upstream, 'HEAD')
  const copy = workingCopyOf('fetch', source)
  const workingHead = revisionOf(copy, 'HEAD')
  const bundleFile = join(directory, 'feature.bundle')
  git(upstream, 'bundle', 'create', bundleFile, 'refs/heads/spyria/upstream-fetch', '^main')
  const bundle = Buffer.from(await Bun.file(bundleFile).bytes()).toString('base64')
  const { call } = started({ workspaceDirectory: copy })
  expect(await call('POST', '/api/workspace/fetch', { branch: 'spyria/upstream-fetch', head, bundle })).toEqual({
    status: 200,
    body: { ref: 'origin/spyria/upstream-fetch' },
  })
  expect(revisionOf(copy, 'refs/remotes/origin/spyria/upstream-fetch')).toBe(head)
  expect(revisionOf(copy, 'HEAD')).toBe(workingHead)
  expect((await call('POST', '/api/workspace/fetch', { branch: 'spyria/again', head, bundle: '' })).body).toEqual({
    ref: 'origin/spyria/again',
  })
  expect(revisionOf(copy, 'refs/remotes/origin/spyria/again')).toBe(head)
  for (const request of [
    { branch: 'main', head, bundle },
    { branch: 'spyria/upstream-fetch', head: workingHead, bundle },
    { branch: 'spyria/missing', head: '0'.repeat(40), bundle: '' },
  ])
    expect((await call('POST', '/api/workspace/fetch', request)).body).toEqual({
      error: `The branch ${request.branch} could not be read from the bundle`,
    })
  for (const request of [
    { branch: '--all', head, bundle: '' },
    { branch: 'main', head: 'HEAD', bundle: '' },
    { branch: 'main', head },
  ])
    expect(await call('POST', '/api/workspace/fetch', request)).toEqual({
      status: 422,
      body: { error: 'The fetch request is not valid' },
    })
})

test('a FIFO in the workspace is not read, so a file read or a media read never waits on it', async () => {
  const fifo = join(workspace, 'pipe.png')
  if (!existsSync(fifo)) Bun.spawnSync(['mkfifo', fifo])
  const reads = await Promise.race([
    Promise.all(
      ['file', 'media', 'file', 'media', 'file'].map(
        async (kind) => (await read(`/api/workspace/${kind}?path=pipe.png`)).status,
      ),
    ),
    Bun.sleep(3000).then(() => 'blocked'),
  ])
  expect(reads).toEqual([404, 404, 404, 404, 404])
  expect((await read('/api/workspace/file?path=src/app.ts')).status).toBe(200)
})

const archiveOf = (files: Record<string, string>) => {
  const folder = mkdtempSync(join(directory, 'archive-'))
  write(folder, files)
  return Buffer.from(Bun.spawnSync(['tar', '-cz', '-C', folder, '.']).stdout).toString('base64')
}

test('a repository copy unpacks into repositories/<owner>/<repo>, replaces the whole copy or only the path asked for, and refuses names or paths that leave it', async () => {
  const repositories = join(directory, 'repositories')
  const { call } = started({ repositoriesDirectory: repositories })
  const copy = join(repositories, 'acme/lib')
  const copyRequest = (archive: string, path?: string) =>
    call('POST', '/api/workspace/repository', { repository: 'acme/lib', archive, ...(path && { path }) })

  expect(
    await copyRequest(archiveOf({ 'README.md': 'v1\n', 'packages/ui/button.ts': 'v1\n', 'old.md': 'v1\n' })),
  ).toEqual({
    status: 200,
    body: { directory: copy },
  })
  expect(await Bun.file(join(copy, 'packages/ui/button.ts')).text()).toBe('v1\n')
  expect(await copyRequest(archiveOf({ 'packages/ui/button.ts': 'v2\n' }), 'packages/ui')).toEqual({
    status: 200,
    body: { directory: join(copy, 'packages/ui') },
  })
  expect(await Bun.file(join(copy, 'packages/ui/button.ts')).text()).toBe('v2\n')
  expect(await Bun.file(join(copy, 'README.md')).text()).toBe('v1\n')
  expect(await copyRequest(archiveOf({ 'README.md': 'v3\n' }))).toMatchObject({ status: 200 })
  expect(existsSync(join(copy, 'old.md'))).toBe(false)
  expect(existsSync(join(copy, 'packages'))).toBe(false)
  expect(await Bun.file(join(copy, 'README.md')).text()).toBe('v3\n')

  expect(await copyRequest(Buffer.from('not an archive').toString('base64'))).toEqual({
    status: 422,
    body: { error: 'The files of acme/lib could not be unpacked' },
  })
  expect(await Bun.file(join(copy, 'README.md')).text()).toBe('v3\n')
  expect(await copyRequest(archiveOf({ 'README.md': 'v4\n' }), 'README.md')).toMatchObject({ status: 200 })
  expect(await copyRequest(archiveOf({ 'other.md': 'v5\n' }), 'README.md')).toEqual({
    status: 422,
    body: { error: 'The files of acme/lib hold no README.md' },
  })
  expect(await Bun.file(join(copy, 'README.md')).text()).toBe('v4\n')
  const outside = join(directory, 'outside-the-copy')
  write(outside, { 'src/keep.ts': 'kept\n' })
  symlinkSync(outside, join(copy, 'linked'))
  expect(await copyRequest(archiveOf({ 'linked/src/x.ts': 'x\n' }), 'linked/src')).toEqual({
    status: 422,
    body: { error: 'acme/lib/linked/src goes through a link in the copy: copy the whole repository again' },
  })
  expect(await Bun.file(join(outside, 'src/keep.ts')).text()).toBe('kept\n')
  for (const request of [
    { repository: '../etc', archive: '' },
    { repository: 'acme/..', archive: '' },
    { repository: 'acme/lib/extra', archive: '' },
    { repository: 'acme/lib', path: '../../outside', archive: '' },
    { repository: 'acme/lib' },
  ])
    expect(await call('POST', '/api/workspace/repository', request)).toEqual({
      status: 422,
      body: { error: 'The repository copy request is not valid' },
    })
  expect(readdirSync(join(repositories, '.incoming'))).toEqual([])
})
