import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, posix, relative, sep } from 'node:path'

const maximumEntries = 500
const maximumFileBytes = 256_000
const maximumMediaBytes = 20 * 1024 * 1024
const maximumPatchCharacters = 400_000
const maximumCommits = 200
const branchPattern = /^\w[\w./-]*$/
const repositoryNamePattern = /^\w[\w-]*\/(?!\.\.?$)[\w.][\w.-]*$/
const incomingFolder = '.incoming'
const commitPattern = /^[0-9a-f]{40}$/
const maximumBundleBytes = 12_000_000
const identityPattern = /^[^<>\n\0]+$/
const baseRef = 'refs/spyria/base'
const pushedRef = 'refs/spyria/pushed'

const git = async (cwd: string, args: string[], env: Record<string, string>, input = '') => {
  const child = Bun.spawn(['git', '-C', cwd, ...args], {
    env,
    stdin: new TextEncoder().encode(input),
    stdout: 'pipe',
    stderr: 'ignore',
  })
  const output = await new Response(child.stdout).text()
  return (await child.exited) === 0 ? output : ''
}

export const insideWorkspace = async (root: string, path: string) => {
  const [workspace, resolved] = await Promise.all(
    [root, join(root, path)].map((candidate) => realpath(candidate).catch(() => undefined)),
  )
  return workspace && (resolved === workspace || resolved?.startsWith(`${workspace}${sep}`)) ? resolved : undefined
}

export const excludedPatternOf = (path: string) =>
  `/${path.replace(/[\\*?[]/g, '\\$&').replace(/ +$/, (spaces) => '\\ '.repeat(spaces.length))}`

const ownExclusionsOf = async (root: string) =>
  new Set((await readFile(join(root, '.git', 'info', 'exclude'), 'utf8').catch(() => '')).split('\n'))

export const visibleEntriesOf = async (root: string, directory: string, path: string, env: Record<string, string>) => {
  const entries = (await readdir(directory, { withFileTypes: true }).catch(() => [])).filter(
    (entry) => entry.name !== '.git',
  )
  const paths = entries.map((entry) => posix.join(path, entry.name))
  const [ignored, ownExclusions] = await Promise.all([
    git(root, ['check-ignore', '--stdin'], env, paths.join('\n')).then((output) => new Set(output.split('\n'))),
    ownExclusionsOf(root),
  ])
  return entries.flatMap((entry, index) => {
    const entryPath = paths[index] ?? entry.name
    const isHidden = ignored.has(entryPath) && !ownExclusions.has(excludedPatternOf(entryPath))
    return isHidden ? [] : [{ entry, path: entryPath }]
  })
}

export const treeOf = async (root: string, path: string, env: Record<string, string>) => {
  const directory = await insideWorkspace(root, path)
  const visible = directory ? await visibleEntriesOf(root, directory, path, env) : []
  const listed = visible
    .map(({ entry, path: entryPath }) => ({ name: entry.name, path: entryPath, isFolder: entry.isDirectory() }))
    .sort((first, second) => Number(second.isFolder) - Number(first.isFolder) || first.name.localeCompare(second.name))
  return { entries: listed.slice(0, maximumEntries), truncated: listed.length > maximumEntries }
}

export const openRegularFile = async (file: string | undefined) => {
  const isRegularFile = file && (await stat(file).catch(() => undefined))?.isFile()
  const handle = isRegularFile
    ? await open(file, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => undefined)
    : undefined
  if (handle && !(await handle.stat()).isFile()) {
    await handle.close()
    return undefined
  }
  return handle
}

export const fileOf = async (root: string, path: string) => {
  const handle = await openRegularFile(await insideWorkspace(root, path))
  if (!handle) return undefined
  try {
    const buffer = Buffer.alloc(maximumFileBytes + 1)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    const bytes = buffer.subarray(0, Math.min(bytesRead, maximumFileBytes))
    const isBinary = bytes.includes(0)
    return { content: isBinary ? '' : bytes.toString('utf8'), isBinary, truncated: bytesRead > maximumFileBytes }
  } catch {
    return undefined
  } finally {
    await handle.close()
  }
}

export const mediaOf = async (root: string, path: string) => {
  const handle = await openRegularFile(await insideWorkspace(root, isAbsolute(path) ? relative(root, path) : path))
  if (!handle) return undefined
  try {
    const stats = await handle.stat()
    if (stats.size > maximumMediaBytes) return { isTooLarge: true }
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(stats.size), 0, stats.size, 0)
    return { content: buffer.subarray(0, bytesRead).toString('base64') }
  } catch {
    return undefined
  } finally {
    await handle.close()
  }
}

const baseRefOf = async (root: string, base: string, env: Record<string, string>) => {
  if (!branchPattern.test(base)) return undefined
  for (const ref of [baseRef, `refs/remotes/origin/${base}`])
    if ((await git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], env)).trim()) return ref
  return undefined
}

class GitReadFailed extends Error {
  constructor(command: string) {
    super(`git ${command} failed while reading the workspace`)
  }
}

const cappedGit = async (cwd: string, args: string[], env: Record<string, string>) => {
  const child = Bun.spawn(['git', '-C', cwd, ...args], { env, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' })
  const decoder = new TextDecoder()
  let text = ''
  for await (const chunk of child.stdout) {
    text += decoder.decode(chunk, { stream: true })
    if (text.length > maximumPatchCharacters) break
  }
  const isCut = text.length > maximumPatchCharacters
  if (isCut) child.kill()
  if (!isCut && (await child.exited) !== 0) throw new GitReadFailed(args[0] ?? '')
  return { text: text.slice(0, maximumPatchCharacters), isCut }
}

const mergeBaseOf = async (root: string, base: string, env: Record<string, string>) => {
  const ref = await baseRefOf(root, base, env)
  return ref ? (await git(root, ['merge-base', ref, 'HEAD'], env)).trim() : ''
}

const cutPartsOf = (parts: Record<string, { isCut: boolean }>) =>
  Object.entries(parts)
    .filter(([, { isCut }]) => isCut)
    .map(([name]) => name)

const copyIndexKeepingItsTime = async (from: string, to: string) => {
  const { atime, mtime } = await stat(from)
  await copyFile(from, to)
  await utimes(to, atime, mtime)
}

export const changesOf = async (root: string, base: string, env: Record<string, string>) => {
  const mergeBase = await mergeBaseOf(root, base, env)
  if (!mergeBase) return { files: '', unstaged: '', staged: '', truncated: false, cut: [] }
  const index = join(tmpdir(), `spyria-index-${crypto.randomUUID()}`)
  try {
    await copyIndexKeepingItsTime(join(root, '.git', 'index'), index).catch(() => undefined)
    const indexEnvironment = { ...env, GIT_INDEX_FILE: index }
    await git(root, ['add', '--ignore-removal', '--intent-to-add', '.'], indexEnvironment)
    const [files, unstaged, staged] = await Promise.all([
      cappedGit(root, ['diff', '--name-status', '--no-renames', '-z', mergeBase], indexEnvironment),
      cappedGit(root, ['diff', '--histogram', '--no-renames', '--no-color'], indexEnvironment),
      cappedGit(root, ['diff', '--cached', '--histogram', '--no-renames', '--no-color', 'HEAD'], env),
    ])
    const cut = cutPartsOf({ files, unstaged, staged })
    return { files: files.text, unstaged: unstaged.text, staged: staged.text, truncated: cut.length > 0, cut }
  } finally {
    await rm(index, { force: true })
  }
}

export const commitLogOf = async (root: string, base: string, env: Record<string, string>) => {
  const mergeBase = await mergeBaseOf(root, base, env)
  if (!mergeBase) return { log: '', commitPatches: '', hasMoreCommits: false, truncated: false, cut: [] }
  const range = `${mergeBase}..HEAD`
  const [log, commitPatches, count] = await Promise.all([
    cappedGit(
      root,
      ['log', '-z', `--max-count=${maximumCommits}`, '--format=%H%x00%s%x00%an%x00%aI%x00%b', range],
      env,
    ),
    cappedGit(
      root,
      [
        'log',
        '--remerge-diff',
        '--histogram',
        '--no-renames',
        '--no-color',
        `--max-count=${maximumCommits}`,
        '--format=%x00%H',
        range,
      ],
      env,
    ),
    git(root, ['rev-list', '--count', range], env),
  ])
  const cut = cutPartsOf({ log, commitPatches })
  return {
    log: log.text,
    commitPatches: commitPatches.text,
    hasMoreCommits: Number(count) > maximumCommits,
    truncated: cut.length > 0,
    cut,
  }
}

const gitBytes = async (cwd: string, args: string[], env: Record<string, string>, input = '') => {
  const child = Bun.spawn(['git', '-C', cwd, ...args], {
    env,
    stdin: new TextEncoder().encode(input),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [bytes, errors] = await Promise.all([new Response(child.stdout).bytes(), new Response(child.stderr).text()])
  return { isDone: (await child.exited) === 0, bytes, errors }
}

const isCommit = async (root: string, sha: string, env: Record<string, string>) =>
  Boolean(await git(root, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], env))

const commitsLeftOutOf = async (
  root: string,
  tip: string,
  prerequisite: string | null,
  env: Record<string, string>,
) => {
  const fetchedWithoutTip = await git(
    root,
    ['for-each-ref', `--no-contains=${tip}`, '--format=%(objectname)', 'refs/remotes/origin', baseRef, pushedRef],
    env,
  )
  const isPrerequisiteWithoutTip =
    prerequisite !== null &&
    (await isCommit(root, prerequisite, env)) &&
    !(await gitBytes(root, ['merge-base', '--is-ancestor', tip, prerequisite], env)).isDone
  return [
    ...new Set([...fetchedWithoutTip.split('\n').filter(Boolean), ...(isPrerequisiteWithoutTip ? [prerequisite] : [])]),
  ]
}

export const bundleOf = async (
  root: string,
  { branch, prerequisite }: { branch?: unknown; prerequisite?: unknown },
  env: Record<string, string>,
) => {
  const isPrerequisite = typeof prerequisite === 'string' && commitPattern.test(prerequisite)
  if (typeof branch !== 'string' || !branchPattern.test(branch) || (prerequisite !== null && !isPrerequisite))
    return { failure: 'The bundle request is not valid' }
  const tip = (await git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], env)).trim()
  if (!tip) return { failure: `The branch ${branch} has no commit in the runtime` }
  if (tip === prerequisite) return { bundle: '' }
  const leftOut = await commitsLeftOutOf(root, tip, isPrerequisite ? prerequisite : null, env)
  const revisions = [tip, ...leftOut.map((commit) => `^${commit}`)]
  const boundary = (await git(root, ['rev-list', '--boundary', ...revisions], env))
    .split('\n')
    .flatMap((line) => (line.startsWith('-') ? [line.slice(1)] : []))
  const packed = await gitBytes(
    root,
    ['pack-objects', '--stdout', '--revs', '--delta-base-offset', '-q'],
    env,
    `${revisions.join('\n')}\n`,
  )
  if (!packed.isDone) return { failure: `The branch could not be bundled: ${packed.errors.trim()}` }
  const header = `# v2 git bundle\n${boundary.map((commit) => `-${commit}\n`).join('')}${tip} refs/heads/${branch}\n\n`
  const bundled = { bytes: Buffer.concat([Buffer.from(header), packed.bytes]) }
  if (bundled.bytes.byteLength > maximumBundleBytes)
    return {
      failure: `The new commits weigh more than ${maximumBundleBytes / 1_000_000} MB; push them from your machine`,
    }
  return { bundle: Buffer.from(bundled.bytes).toString('base64') }
}

const countsAgainst = async (root: string, ref: string | undefined, env: Record<string, string>) => {
  const [behind, ahead] = ref
    ? (await git(root, ['rev-list', '--left-right', '--count', `${ref}...HEAD`], env)).trim().split('\t').map(Number)
    : []
  return ahead === undefined || behind === undefined || Number.isNaN(ahead) ? undefined : { ahead, behind }
}

export const statusOf = async (root: string, base: string, env: Record<string, string>) => {
  const ref = await baseRefOf(root, base, env)
  const [head, baseHead, toBase, toPushed, pushedLog, uncommitted] = await Promise.all([
    git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], env),
    ref ? git(root, ['rev-parse', ref], env) : '',
    countsAgainst(root, ref, env),
    countsAgainst(root, pushedRef, env),
    git(root, ['log', '--walk-reflogs', '--max-count=1', '--format=%gd', '--date=unix', pushedRef], env),
    git(root, ['status', '--porcelain', '--no-renames', '--untracked-files=all', '-z'], env),
  ])
  const [, pushedSeconds] = /@\{(\d+)\}/.exec(pushedLog) ?? []
  return {
    ...(head.trim() && { head: head.trim() }),
    ...(baseHead.trim() && { baseHead: baseHead.trim() }),
    ...(toBase && { aheadOfBase: toBase.ahead, behindBase: toBase.behind }),
    ...(toPushed && { aheadOfPushed: toPushed.ahead, behindPushed: toPushed.behind }),
    ...(pushedSeconds && { pushedAt: new Date(Number(pushedSeconds) * 1000).toISOString() }),
    uncommitted: uncommitted.split('\0').filter(Boolean).length,
  }
}

export const gitIdentityOf = (author: unknown) => {
  const { name, email } = (author ?? {}) as { name?: unknown; email?: unknown }
  if (typeof name !== 'string' || typeof email !== 'string') return undefined
  if (!identityPattern.test(name) || !identityPattern.test(email)) return undefined
  return { name, email }
}

const authorEnvironmentOf = (author: unknown) => {
  const identity = gitIdentityOf(author)
  if (!identity) return undefined
  const { name, email } = identity
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email }
}

type FetchedBranch = { branch: string; head: string; bundle: string }

const fetchedBranchOf = ({ branch, head, bundle }: { branch?: unknown; head?: unknown; bundle?: unknown }) =>
  typeof branch === 'string' &&
  branchPattern.test(branch) &&
  typeof head === 'string' &&
  commitPattern.test(head) &&
  typeof bundle === 'string'
    ? { branch, head, bundle }
    : undefined

const fetchedInto = async (
  root: string,
  ref: string,
  { branch, head, bundle }: FetchedBranch,
  env: Record<string, string>,
) => {
  if (!bundle) return (await isCommit(root, head, env)) && (await gitBytes(root, ['update-ref', ref, head], env)).isDone
  const file = join(tmpdir(), `spyria-fetch-${crypto.randomUUID()}.bundle`)
  try {
    await Bun.write(file, Buffer.from(bundle, 'base64'))
    const heads = await git(root, ['bundle', 'list-heads', file], env)
    if (heads !== `${head} refs/heads/${branch}\n`) return false
    if (!(await gitBytes(root, ['bundle', 'verify', '--quiet', file], env)).isDone) return false
    return (await gitBytes(root, ['fetch', '--quiet', '--no-tags', file, `+refs/heads/${branch}:${ref}`], env)).isDone
  } finally {
    await rm(file, { force: true })
  }
}

export const fetchOf = async (
  root: string,
  request: { branch?: unknown; head?: unknown; bundle?: unknown },
  env: Record<string, string>,
) => {
  const fetched = fetchedBranchOf(request)
  if (!fetched) return { failure: 'The fetch request is not valid' }
  if (!(await fetchedInto(root, `refs/remotes/origin/${fetched.branch}`, fetched, env)))
    return { failure: `The branch ${fetched.branch} could not be read from the bundle` }
  return { ref: `origin/${fetched.branch}` }
}

export const mergeOf = async (
  root: string,
  { base, head, bundle, author }: { base?: unknown; head?: unknown; bundle?: unknown; author?: unknown },
  env: Record<string, string>,
) => {
  const authorEnvironment = authorEnvironmentOf(author)
  const fetched = fetchedBranchOf({ branch: base, head, bundle })
  if (!fetched || !authorEnvironment) return { failure: 'The update request is not valid' }
  if ((await git(root, ['status', '--porcelain'], env)).trim())
    return { failure: 'Commit the uncommitted changes before updating from base' }
  if (!(await fetchedInto(root, baseRef, fetched, env)))
    return { failure: `The base branch ${fetched.branch} could not be read from the bundle` }
  if ((await gitBytes(root, ['merge-base', '--is-ancestor', baseRef, 'HEAD'], env)).isDone) return { isUpToDate: true }
  const working = (await git(root, ['branch', '--show-current'], env)).trim()
  const merged = await gitBytes(
    root,
    ['merge', '--no-ff', '--no-edit', '-m', `Merge branch '${fetched.branch}' into ${working}`, baseRef],
    { ...env, ...authorEnvironment },
  )
  if (merged.isDone) return { isUpToDate: false }
  const conflicts = (await git(root, ['diff', '--name-only', '--diff-filter=U'], env)).split('\n').filter(Boolean)
  await gitBytes(root, ['merge', '--abort'], env)
  return conflicts.length > 0 ? { conflicts } : { failure: `The merge failed: ${merged.errors.trim()}` }
}

const isBranchName = (branch: unknown): branch is string =>
  typeof branch === 'string' && branchPattern.test(branch) && !branch.includes('..')

const unpublishedCommitsOf = async (root: string, env: Record<string, string>) => {
  const isPushed = Boolean((await git(root, ['rev-parse', '--verify', '--quiet', pushedRef], env)).trim())
  const unpublished = await git(
    root,
    ['rev-list', '--count', 'HEAD', '--not', baseRef, '--remotes', ...(isPushed ? [pushedRef] : [])],
    env,
  )
  return Number(unpublished.trim())
}

export const startBranchOf = async (
  root: string,
  { base, branch, head, bundle }: { base?: unknown; branch?: unknown; head?: unknown; bundle?: unknown },
  env: Record<string, string>,
) => {
  const fetched = fetchedBranchOf({ branch: base, head, bundle })
  if (!fetched || !isBranchName(branch)) return { failure: 'The branch request is not valid' }
  if ((await git(root, ['status', '--porcelain'], env)).trim())
    return { failure: 'Commit or drop the uncommitted changes before starting a new branch' }
  if (!(await fetchedInto(root, baseRef, fetched, env)))
    return { failure: `The base branch ${fetched.branch} could not be read from the bundle` }
  const unpublished = await unpublishedCommitsOf(root, env)
  if (unpublished > 0)
    return {
      failure: `${unpublished === 1 ? '1 commit' : `${unpublished} commits`} of this branch ${unpublished === 1 ? 'is' : 'are'} in no pull request: open a pull request for ${unpublished === 1 ? 'it' : 'them'} or drop ${unpublished === 1 ? 'it' : 'them'} first`,
    }
  const switched = await gitBytes(root, ['switch', '--quiet', '--no-track', '--create', branch, baseRef], env)
  if (!switched.isDone) return { failure: `The branch ${branch} could not be started: ${switched.errors.trim()}` }
  await gitBytes(root, ['update-ref', '-d', pushedRef], env)
  return { branch, head: fetched.head }
}

export const pushedOf = async (root: string, { head }: { head?: unknown }, env: Record<string, string>) => {
  if (typeof head !== 'string' || !commitPattern.test(head)) return { failure: 'The pushed head is not valid' }
  if (!(await isCommit(root, head, env))) return { failure: 'The pushed head is not in the runtime' }
  await gitBytes(root, ['update-ref', '--create-reflog', '-m', 'pushed', pushedRef, head], env)
  return {}
}

const extracted = async (directory: string, archive: string, env: Record<string, string>) => {
  const child = Bun.spawn(['tar', '-xz', '--no-same-owner', '--no-same-permissions', '-C', directory], {
    env,
    stdin: Buffer.from(archive, 'base64'),
    stdout: 'ignore',
    stderr: 'ignore',
  })
  return (await child.exited) === 0
}

const repositoryPathOf = (path: unknown) => {
  if (path === undefined || path === null) return ''
  if (typeof path !== 'string') return undefined
  const segments = path.split('/').filter(Boolean)
  return segments.every((segment) => segment !== '.' && segment !== '..') ? segments.join('/') : undefined
}

const passesThroughLink = async (root: string, relativePath: string) => {
  const segments = relativePath.split('/')
  for (const [index] of segments.entries()) {
    const entry = await lstat(join(root, ...segments.slice(0, index + 1))).catch(() => undefined)
    if (!entry) return false
    if (entry.isSymbolicLink()) return true
  }
  return false
}

export const repositoryCopyOf = async (
  repositoriesRoot: string,
  { repository, path, archive }: { repository?: unknown; path?: unknown; archive?: unknown },
  env: Record<string, string>,
) => {
  const copiedPath = repositoryPathOf(path)
  const isValid = typeof repository === 'string' && repositoryNamePattern.test(repository)
  if (!isValid || copiedPath === undefined || typeof archive !== 'string')
    return { failure: 'The repository copy request is not valid' }
  const directory = join(repositoriesRoot, repository)
  const incoming = join(repositoriesRoot, incomingFolder, crypto.randomUUID())
  try {
    await mkdir(incoming, { recursive: true })
    if (!(await extracted(incoming, archive, env)))
      return { failure: `The files of ${repository} could not be unpacked` }
    const target = join(directory, copiedPath)
    if (await passesThroughLink(repositoriesRoot, join(repository, copiedPath)))
      return {
        failure: `${join(repository, copiedPath)} goes through a link in the copy: copy the whole repository again`,
      }
    const copied = join(incoming, copiedPath)
    if (!(await lstat(copied).catch(() => undefined)))
      return { failure: `The files of ${repository} hold no ${copiedPath}` }
    await mkdir(join(target, '..'), { recursive: true })
    await rm(target, { recursive: true, force: true })
    await rename(copied, target)
    return { directory: target }
  } finally {
    await rm(incoming, { recursive: true, force: true })
  }
}
