import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { branchBundle, pushBundle, repositoryArchive } from './bundles.ts'

const directory = mkdtempSync(join(tmpdir(), 'spyria-bundles-'))
afterAll(() => rmSync(directory, { recursive: true, force: true }))

const git = (...command: string[]) => {
  const result = Bun.spawnSync(
    ['git', '-c', 'init.defaultBranch=main', '-c', 'user.name=Alice', '-c', 'user.email=alice@example.com', ...command],
    { cwd: directory, stderr: 'pipe' },
  )
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  return result.stdout.toString().trim()
}

test('a branch bundle over 12 MB is refused while it streams, with the update-from-your-machine reason; a smaller one is sent whole', async () => {
  git('init', '-q', 'upstream')
  writeFileSync(join(directory, 'upstream', 'small.bin'), crypto.getRandomValues(new Uint8Array(1_000)))
  git('-C', 'upstream', 'add', '.')
  git('-C', 'upstream', 'commit', '-q', '-m', 'Small data')
  const url = `file://${join(directory, 'upstream')}`
  const fetchBase = (runtimeHeads: string[]) =>
    branchBundle({ url, token: 'unused', branch: 'main', baseBranch: 'main', runtimeHeads })
  const small = await fetchBase([])
  expect(small).toMatchObject({ head: git('-C', 'upstream', 'rev-parse', 'main') })
  const smallHead = String((small as { head: string }).head)
  writeFileSync(join(directory, 'small.bundle'), Buffer.from(String((small as { bundle: string }).bundle), 'base64'))
  expect(git('bundle', 'list-heads', 'small.bundle')).toBe(`${smallHead} refs/heads/main`)
  writeFileSync(join(directory, 'upstream', 'large.bin'), crypto.getRandomValues(new Uint8Array(12_100_000)))
  git('-C', 'upstream', 'add', '.')
  git('-C', 'upstream', 'commit', '-q', '-m', 'Large data')
  expect(await fetchBase([smallHead])).toEqual({
    failure: 'The new commits of main weigh more than 12 MB; bring them in from your machine',
  })
}, 30_000)

test('a branch bundle excludes what the runtime holds, falls back to the base for a branch it never saw, is empty when the runtime already has the head, and names a missing branch', async () => {
  git('init', '-q', 'feature-upstream')
  const upstream = join(directory, 'feature-upstream')
  const commit = (message: string) => {
    writeFileSync(join(upstream, `${message}.txt`), message)
    git('-C', 'feature-upstream', 'add', '.')
    git('-C', 'feature-upstream', 'commit', '-q', '-m', message)
    return git('-C', 'feature-upstream', 'rev-parse', 'HEAD')
  }
  const forkPoint = commit('base')
  git('-C', 'feature-upstream', 'checkout', '-q', '-b', 'feature')
  const featureHead = commit('feature')
  git('-C', 'feature-upstream', 'checkout', '-q', 'main')
  const runtimeBase = commit('later-base')
  const url = `file://${upstream}`
  const fetchFeature = (runtimeHeads: string[]) =>
    branchBundle({ url, token: 'unused', branch: 'feature', baseBranch: 'main', runtimeHeads })

  const thin = (await fetchFeature([runtimeBase, 'not-a-commit'])) as { head: string; bundle: string }
  expect(thin.head).toBe(featureHead)
  writeFileSync(join(directory, 'feature.bundle'), Buffer.from(thin.bundle, 'base64'))
  expect(git('bundle', 'list-heads', 'feature.bundle')).toBe(`${featureHead} refs/heads/feature`)
  const verified = Bun.spawnSync(['git', 'bundle', 'verify', join(directory, 'feature.bundle')], { cwd: upstream })
  expect(`${verified.stdout}${verified.stderr}`).toContain(forkPoint)
  expect(await fetchFeature([featureHead])).toEqual({ head: featureHead, bundle: '' })
  expect(await branchBundle({ url, token: 'unused', branch: 'gone', baseBranch: 'main', runtimeHeads: [] })).toEqual({
    failure: 'There is no branch gone on GitHub',
  })
}, 30_000)

test('a branch that merged its base pushes, with the base commits its bundle starts from fetched by id', async () => {
  git('init', '-q', '--bare', 'merge-upstream.git')
  git('clone', '-q', 'merge-upstream.git', 'merge-runtime')
  const runtime = join(directory, 'merge-runtime')
  const commit = (message: string) => {
    writeFileSync(join(runtime, `${message}.txt`), message)
    git('-C', 'merge-runtime', 'add', '.')
    git('-C', 'merge-runtime', 'commit', '-q', '-m', message)
  }
  commit('base')
  git('-C', 'merge-runtime', 'push', '-q', 'origin', 'main')
  git('-C', 'merge-runtime', 'checkout', '-q', '-b', 'feature')
  commit('feature')
  git('-C', 'merge-runtime', 'push', '-q', 'origin', 'feature')
  git('-C', 'merge-runtime', 'checkout', '-q', 'main')
  commit('first-base-update')
  commit('second-base-update')
  git('-C', 'merge-runtime', 'push', '-q', 'origin', 'main')
  git('-C', 'merge-runtime', 'checkout', '-q', 'feature')
  git('-C', 'merge-runtime', 'merge', '-q', '--no-edit', 'main')
  const mergedHead = git('-C', 'merge-runtime', 'rev-parse', 'HEAD')
  const bundleOf = async (branch: string, prerequisite: string | null) => {
    const bundled = Bun.spawnSync(['git', 'bundle', 'create', '-', `refs/heads/${branch}`, `^${prerequisite}`], {
      cwd: runtime,
      stderr: 'pipe',
    })
    return { bundle: Buffer.from(bundled.stdout).toString('base64') }
  }
  const url = `file://${join(directory, 'merge-upstream.git')}`
  expect(await pushBundle({ url, token: 'unused', branch: 'feature', baseBranch: 'main', bundleOf })).toEqual({
    head: mergedHead,
  })
  expect(git('-C', 'merge-upstream.git', 'rev-parse', 'feature')).toBe(mergedHead)
}, 30_000)

test('a branch fast-forwarded onto the merge commit of its own pull request pushes, though its bundle starts from that merge commit only; a rewritten branch is still refused', async () => {
  git('init', '-q', '--bare', 'merged-upstream.git')
  git('clone', '-q', 'merged-upstream.git', 'merged-runtime')
  const runtime = join(directory, 'merged-runtime')
  const commit = (message: string) => {
    writeFileSync(join(runtime, `${message}.txt`), message)
    git('-C', 'merged-runtime', 'add', '.')
    git('-C', 'merged-runtime', 'commit', '-q', '-m', message)
    return git('-C', 'merged-runtime', 'rev-parse', 'HEAD')
  }
  commit('base')
  git('-C', 'merged-runtime', 'push', '-q', 'origin', 'main')
  git('-C', 'merged-runtime', 'checkout', '-q', '-b', 'feature')
  commit('feature')
  git('-C', 'merged-runtime', 'push', '-q', 'origin', 'feature')
  git('-C', 'merged-runtime', 'checkout', '-q', 'main')
  commit('other-work')
  git('-C', 'merged-runtime', 'merge', '-q', '--no-ff', '-m', 'Merge pull request #1', 'feature')
  const mergeCommit = git('-C', 'merged-runtime', 'rev-parse', 'HEAD')
  git('-C', 'merged-runtime', 'push', '-q', 'origin', 'main')
  git('-C', 'merged-runtime', 'checkout', '-q', 'feature')
  git('-C', 'merged-runtime', 'merge', '-q', '--ff-only', 'main')
  const nextHead = commit('next-work')
  const bundleOf = async (branch: string) => {
    const bundled = Bun.spawnSync(['git', 'bundle', 'create', '-', `refs/heads/${branch}`, `^${mergeCommit}`], {
      cwd: runtime,
      stderr: 'pipe',
    })
    return { bundle: Buffer.from(bundled.stdout).toString('base64') }
  }
  const url = `file://${join(directory, 'merged-upstream.git')}`
  const push = () => pushBundle({ url, token: 'unused', branch: 'feature', baseBranch: 'main', bundleOf })

  expect(await push()).toEqual({ head: nextHead })
  expect(git('-C', 'merged-upstream.git', 'rev-parse', 'feature')).toBe(nextHead)

  git('-C', 'merged-runtime', 'reset', '-q', '--hard', mergeCommit)
  commit('rewritten-work')
  expect(await push()).toEqual({ failure: expect.stringContaining('non-fast-forward') })
  expect(git('-C', 'merged-upstream.git', 'rev-parse', 'feature')).toBe(nextHead)
}, 30_000)

test('a repository archive holds the files at the tip of the default branch or the one named, only the path asked for, and names what is missing or too large', async () => {
  git('init', '-q', 'read-upstream')
  const upstream = join(directory, 'read-upstream')
  mkdirSync(join(upstream, 'packages/ui'), { recursive: true })
  writeFileSync(join(upstream, 'README.md'), 'main\n')
  writeFileSync(join(upstream, 'packages/ui/button.ts'), 'export const button = 1\n')
  git('-C', 'read-upstream', 'add', '.')
  git('-C', 'read-upstream', 'commit', '-q', '-m', 'Main')
  const mainHead = git('-C', 'read-upstream', 'rev-parse', 'HEAD')
  git('-C', 'read-upstream', 'checkout', '-q', '-b', 'release')
  writeFileSync(join(upstream, 'README.md'), 'release\n')
  git('-C', 'read-upstream', 'commit', '-q', '-am', 'Release')
  const releaseHead = git('-C', 'read-upstream', 'rev-parse', 'HEAD')
  git('-C', 'read-upstream', 'checkout', '-q', 'main')
  const url = `file://${upstream}`
  const read = (branch: string | null, path: string | null) =>
    repositoryArchive({ url, token: 'unused', repository: 'acme/lib', branch, path })
  const filesOf = (archived: unknown) => {
    const { archive } = archived as { archive: string }
    const listed = Bun.spawnSync(['tar', '-tz'], { stdin: Buffer.from(archive, 'base64') })
    return listed.stdout.toString().split('\n').filter(Boolean).sort()
  }

  const whole = await read(null, null)
  expect(whole).toMatchObject({ branch: 'main', head: mainHead })
  expect(filesOf(whole)).toEqual(['README.md', 'packages/', 'packages/ui/', 'packages/ui/button.ts'])
  const release = await read('release', 'README.md')
  expect(release).toMatchObject({ branch: 'release', head: releaseHead })
  expect(filesOf(release)).toEqual(['README.md'])
  expect(filesOf(await read(null, 'packages/ui'))).toEqual(['packages/', 'packages/ui/', 'packages/ui/button.ts'])
  expect(await read('gone', null)).toEqual({ failure: 'acme/lib has no branch gone on GitHub' })
  expect(await read(null, 'docs')).toEqual({ failure: 'acme/lib has no docs at main' })
  expect(await read(null, 'pack*')).toEqual({ failure: 'acme/lib has no pack* at main' })

  writeFileSync(join(upstream, 'large.bin'), crypto.getRandomValues(new Uint8Array(12_100_000)))
  git('-C', 'read-upstream', 'add', '.')
  git('-C', 'read-upstream', 'commit', '-q', '-m', 'Large data')
  expect(await read(null, null)).toEqual({
    failure: 'The files of acme/lib weigh more than 12 MB: copy one folder of it with path',
  })
  expect(filesOf(await read(null, 'packages'))).toEqual(['packages/', 'packages/ui/', 'packages/ui/button.ts'])
}, 30_000)

test('a repository archive holds the files as committed, whatever the repository marks export-ignore or export-subst', async () => {
  git('init', '-q', 'attributes-upstream')
  const upstream = join(directory, 'attributes-upstream')
  mkdirSync(join(upstream, 'tests'), { recursive: true })
  writeFileSync(join(upstream, '.gitattributes'), 'tests export-ignore\nversion.txt export-subst\n')
  writeFileSync(join(upstream, 'tests/app.test.ts'), 'test\n')
  writeFileSync(join(upstream, 'version.txt'), '$Format:%H$\n')
  git('-C', 'attributes-upstream', 'add', '.')
  git('-C', 'attributes-upstream', 'commit', '-q', '-m', 'Attributes')
  const read = async (path: string | null) => {
    const archived = await repositoryArchive({
      url: `file://${upstream}`,
      token: 'unused',
      repository: 'acme/attributes',
      branch: null,
      path,
    })
    const folder = mkdtempSync(join(directory, 'attributes-copy-'))
    Bun.spawnSync(['tar', '-xz', '-C', folder], {
      stdin: Buffer.from((archived as { archive: string }).archive, 'base64'),
    })
    return folder
  }

  const whole = await read(null)
  expect(await Bun.file(join(whole, 'tests/app.test.ts')).text()).toBe('test\n')
  expect(await Bun.file(join(whole, 'version.txt')).text()).toBe('$Format:%H$\n')
  expect(await Bun.file(join(await read('tests'), 'tests/app.test.ts')).text()).toBe('test\n')
}, 30_000)

test("a push onto the repository's default branch or the chat's base branch is refused before the runtime is asked for a bundle, and leaves the remote as it was", async () => {
  git('init', '-q', '--bare', 'guarded-upstream.git')
  git('clone', '-q', 'guarded-upstream.git', 'guarded-runtime')
  writeFileSync(join(directory, 'guarded-runtime', 'base.txt'), 'base')
  git('-C', 'guarded-runtime', 'add', '.')
  git('-C', 'guarded-runtime', 'commit', '-q', '-m', 'base')
  git('-C', 'guarded-runtime', 'push', '-q', 'origin', 'main', 'main:develop')
  const baseHead = git('-C', 'guarded-upstream.git', 'rev-parse', 'main')
  const url = `file://${join(directory, 'guarded-upstream.git')}`
  const askedBranches: string[] = []
  const bundleOf = async (branch: string) => {
    askedBranches.push(branch)
    return { bundle: '' }
  }
  for (const { branch, baseBranch } of [
    { branch: 'main', baseBranch: 'develop' },
    { branch: 'develop', baseBranch: 'develop' },
  ])
    expect(await pushBundle({ url, token: 'unused', branch, baseBranch, bundleOf })).toEqual({
      failure: `Spyria does not push onto ${branch}: work on another branch and open a pull request`,
    })
  expect(askedBranches).toEqual([])
  expect(git('-C', 'guarded-upstream.git', 'rev-parse', 'main')).toBe(baseHead)
  expect(await pushBundle({ url, token: 'unused', branch: 'release', baseBranch: 'develop', bundleOf })).toEqual({
    head: undefined,
  })
  expect(askedBranches).toEqual(['release'])
}, 30_000)
