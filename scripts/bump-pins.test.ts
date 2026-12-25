import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  actionPinsIn,
  applyChanges,
  applyTextEdit,
  bodyOf,
  branchOf,
  bunTextEdits,
  type Change,
  checksumsIn,
  conflictsOutside,
  filesOwnedBy,
  type Group,
  groups,
  imagePinsOf,
  imageReferencesIn,
  isDigest,
  isMajorChange,
  lockfilesToRegenerate,
  newerTagsOf,
  nodeTextEdits,
  npmGroupOf,
  pendingOf,
  publishedAfter,
  registryLocationOf,
  repositoryImagePins,
  stepOf,
  titleOf,
  toolPinsIn,
  unfollowedImages,
  workspaceDependencies,
  writeToolPins,
} from './bump-pins.ts'

const repositoryRoot = new URL('../', import.meta.url).pathname
const readRepositoryFile = (file: string) => readFileSync(`${repositoryRoot}${file}`, 'utf8')
const digest = (character: string) => `sha256:${character.repeat(64)}`
const changeOf = (fields: Partial<Change> & Pick<Change, 'name' | 'from' | 'to'>): Change => ({
  links: [],
  files: [],
  apply: () => {},
  ...fields,
})
const groupOf = (id: Group['id']) => {
  const group = groups.find((candidate) => candidate.id === id)
  if (!group) throw new Error(`no group ${id}`)
  return group
}

test('only stable versions newer than the pin count, oldest first, so pre-releases and older lines are ignored', () => {
  const versions = ['2.1.310', '2.1.296', '2.1.290', '2.1.300-beta.1', '2.1.297', '0.169.0-linux-x64', '2.1.311-alpha']
  expect(publishedAfter({ versions, latest: '2.1.310', deprecated: [] }, '2.1.296')).toEqual(['2.1.297', '2.1.310'])
})

test('a version above the latest tag or deprecated is ignored, so a release its maintainers pulled back is not proposed', () => {
  const versions = ['1.0.0', '1.1.0', '1.2.0', '1.3.0']
  expect(publishedAfter({ versions, latest: '1.2.0', deprecated: ['1.1.0'] }, '1.0.0')).toEqual(['1.2.0'])
})

test('a package pinned at a pre-release follows its channel until a stable version comes out', () => {
  const versions = ['0.45.2', '1.0.0-beta.9', '1.0.0-rc.4', '1.0.0-rc.5', '1.0.0-rc.6', '1.1.0-rc.1']
  expect(publishedAfter({ versions, latest: '0.45.2', deprecated: [] }, '1.0.0-rc.4')).toEqual([
    '1.0.0-rc.5',
    '1.0.0-rc.6',
  ])
  expect(publishedAfter({ versions: [...versions, '1.0.0'], latest: '1.0.0', deprecated: [] }, '1.0.0-rc.4')).toEqual([
    '1.0.0-rc.5',
    '1.0.0-rc.6',
    '1.0.0',
  ])
})

test('a major change is a new first version number, or a new minor below 1.0', () => {
  expect(isMajorChange('2.1.296', '2.1.310')).toBe(false)
  expect(isMajorChange('24.24.0-bookworm-slim', '26.1.0-bookworm-slim')).toBe(true)
  expect(isMajorChange('0.118.1', '0.119.2')).toBe(true)
  expect(isMajorChange('0.118.1', '0.118.4')).toBe(false)
  expect(isMajorChange('v3.10.1', 'v4.0.0')).toBe(true)
  expect(isMajorChange('1.0.0-rc.4', '1.0.0-rc.6')).toBe(false)
})

test('an image tag only moves to a newer tag of the same shape, within its major when asked', () => {
  const tags = ['18.7', '18.8', '18.8-alpine', '19.0', '18', 'latest', '17.12']
  expect(newerTagsOf(tags, '18.7')).toEqual(['18.8', '19.0'])
  expect(newerTagsOf(tags, '18.7', { sameMajor: true })).toEqual(['18.8'])
  const nodeTags = ['24.24.0-bookworm-slim', '25.1.0-bookworm-slim', '26.1.0-bookworm-slim', '26.1.0-trixie-slim']
  expect(newerTagsOf(nodeTags, '24.24.0-bookworm-slim', { isAllowed: (tag) => !tag.startsWith('25.') })).toEqual([
    '26.1.0-bookworm-slim',
  ])
  expect(newerTagsOf(['nonroot', 'latest'], 'nonroot')).toEqual([])
})

test('image references are read with their version, and one pinned by digest alone is reported', () => {
  const text = [
    `FROM node:24.24.0-bookworm-slim@${digest('a')} AS build`,
    `COPY --from=ghcr.io/opentofu/opentofu:1.10.6@${digest('b')} /usr/local/bin/tofu /tofu`,
    `    image: postgres:18.7@${digest('c')}`,
    `    ghcr.io/gitleaks/gitleaks@${digest('d')} \\`,
  ].join('\n')
  const { tagged, untagged } = imageReferencesIn('Dockerfile', text)
  expect(tagged.map(({ repository, tag }) => `${repository}:${tag}`)).toEqual([
    'node:24.24.0-bookworm-slim',
    'ghcr.io/opentofu/opentofu:1.10.6',
    'postgres:18.7',
  ])
  expect(untagged).toEqual(['Dockerfile: ghcr.io/gitleaks/gitleaks'])
})

test('an image pinned to two versions in two files fails instead of being bumped in one of them', () => {
  expect(() =>
    imagePinsOf([
      { file: 'a.yml', repository: 'caddy', tag: '2.11.2', digest: digest('a') },
      { file: 'b.yml', repository: 'caddy', tag: '2.11.3', digest: digest('b') },
    ]),
  ).toThrow('caddy is pinned to two versions: 2.11.2 in a.yml and 2.11.3 in b.yml')
})

test('every image the repository pins by digest has its version next to it and a pin that follows it', () => {
  const pins = repositoryImagePins()
  expect(pins.size).toBeGreaterThan(10)
  expect(unfollowedImages([...pins.keys()])).toEqual([])
})

test('a registry digest is written only when it is a sha256 of 64 hex characters', () => {
  expect(isDigest(digest('a'))).toBe(true)
  expect(isDigest('sha256:abc')).toBe(false)
  expect(isDigest(`sha256:${'A'.repeat(64)}`)).toBe(false)
  expect(isDigest(`${digest('a')}\nX-Injected: 1`)).toBe(false)
  expect(isDigest(null)).toBe(false)
})

test('Docker Hub images resolve to its registry and library namespace, others to their own host', () => {
  expect(registryLocationOf('postgres')).toEqual({ host: 'registry-1.docker.io', path: 'library/postgres' })
  expect(registryLocationOf('oven/bun')).toEqual({ host: 'registry-1.docker.io', path: 'oven/bun' })
  expect(registryLocationOf('gcr.io/distroless/cc-debian12')).toEqual({
    host: 'gcr.io',
    path: 'distroless/cc-debian12',
  })
})

test('every place that names the Bun or Node version is found where the bump expects it', () => {
  for (const edit of [...bunTextEdits, ...nodeTextEdits])
    expect(() => applyTextEdit(readRepositoryFile(edit.file), edit, '30.1.0')).not.toThrow()
})

test('a Bun bump moves the setup action, the runtime setup script, the README, the guide and AGENTS.md', () => {
  const moved = bunTextEdits.map((edit) => applyTextEdit(readRepositoryFile(edit.file), edit, '1.6.2'))
  expect(moved.join('\n')).toContain('bun-version: 1.6.2')
  expect(moved.join('\n')).toContain('bun@1.6.2')
  expect(moved.join('\n')).toContain('= 1.6.2 ]')
  expect(moved.join('\n')).toContain('| Bun | 1.6.2 |')
  expect(moved.join('\n')).toContain('Stack: Bun 1.6 ')
  for (const edit of bunTextEdits)
    expect(() => applyTextEdit('no version here', edit, '1.6.2')).toThrow(`${edit.file} no longer names the version`)
})

test('a Node bump moves .node-version, engines and the docs to the new major', () => {
  const moved = nodeTextEdits.map((edit) => applyTextEdit(readRepositoryFile(edit.file), edit, '26.15.1'))
  expect(moved.join('\n')).toContain('"node": ">=26 <27"')
  expect(moved.join('\n')).toContain('Node 26 and Docker')
  expect(moved.join('\n')).toContain('allows `>=26 <27`')
  expect(moved[0]).toBe('26\n')
})

test('every workspace dependency is pinned to one version and falls into one group', () => {
  const dependencies = workspaceDependencies()
  expect(dependencies.size).toBeGreaterThan(40)
  expect(npmGroupOf('react-markdown')).toBe('markdown')
  expect(npmGroupOf('react')).toBe('react')
  expect(npmGroupOf('@opentelemetry/sdk-logs')).toBe('opentelemetry')
  expect(npmGroupOf('@rocicorp/zero')).toBe('zero')
  expect(npmGroupOf('@types/bun')).toBe('bun')
  expect(npmGroupOf('hono')).toBe('libraries')
})

test('every GitHub Action pinned by commit names its version, so it can be followed', () => {
  const files = [...new Bun.Glob('.github/**/*.yml').scanSync({ cwd: repositoryRoot, dot: true })].map((file) => ({
    file,
    text: readRepositoryFile(file),
  }))
  const pinnedLines = files.flatMap(({ text }) => text.match(/uses: \S+@[0-9a-f]{40}.*/g) ?? [])
  const followed = [...actionPinsIn(files).values()]
  expect(pinnedLines.length).toBeGreaterThan(0)
  expect(
    pinnedLines.every((line) => followed.some((pin) => line.includes(`${pin.action}@${pin.commit} # ${pin.tag}`))),
  ).toBe(true)
})

test('a tool bump rewrites its version and the checksum of each platform, and leaves the other tool as pinned', () => {
  const tools = readRepositoryFile('apps/cli/src/tools.ts')
  const sha256 = {
    linux_amd64: 'a'.repeat(64),
    linux_arm64: 'b'.repeat(64),
    darwin_amd64: 'c'.repeat(64),
    darwin_arm64: 'd'.repeat(64),
  }
  for (const [tool, other] of [
    ['cosign', 'tofu'],
    ['tofu', 'cosign'],
  ] as const) {
    const written = writeToolPins(tools, tool, '99.1.7', sha256)
    expect(toolPinsIn(written, tool)).toEqual({ version: '99.1.7', sha256 })
    expect(toolPinsIn(written, other)).toEqual(toolPinsIn(tools, other))
    expect(written.split('\n').length).toBe(tools.split('\n').length)
    expect(writeToolPins(written, tool, toolPinsIn(tools, tool).version, toolPinsIn(tools, tool).sha256)).toBe(tools)
  }
})

test('a pin with nothing newer is written back as develop has it, so a bump left on an open branch is undone', () => {
  const hono = changeOf({ name: 'hono', from: '4.13.28', to: '4.13.28', unchanged: true })
  const jose = changeOf({ name: 'jose', from: '6.2.12', to: '6.3.1' })
  const libraries = groupOf('libraries')
  expect(pendingOf([hono, jose])).toEqual([jose])
  expect(titleOf(libraries, [hono, jose])).toBe('build: Libraries: jose 6.2.12 → 6.3.1')
  expect(bodyOf(libraries, [hono, jose])).not.toContain('`hono`')
  expect(stepOf({ failed: false, changes: [hono], hasOpenPullRequest: true, hasWorkflowToken: true })).toBe('close')
  expect(stepOf({ failed: false, changes: [hono, jose], hasOpenPullRequest: true, hasWorkflowToken: true })).toBe(
    'open-or-update',
  )
})

test('on an open branch every pin is written, those with nothing newer first, so a real change is never overwritten', () => {
  const branch = new Map([
    ['zod', '4.6.1'],
    ['jose', '6.2.12'],
    ['ghcr.io/gitleaks/gitleaks', 'v8.29.0'],
  ])
  const written: string[] = []
  const writing = (name: string, value: string) => () => {
    branch.set(name, value)
    written.push(name)
  }
  const changes = [
    changeOf({ name: 'jose', from: '6.2.12', to: '6.3.1', apply: writing('jose', '6.3.1') }),
    changeOf({
      name: 'ghcr.io/gitleaks/gitleaks',
      from: 'v8.30.1',
      to: 'v8.31.0',
      apply: writing('ghcr.io/gitleaks/gitleaks', 'v8.31.0'),
    }),
    changeOf({ name: 'zod', from: '4.6.7', to: '4.6.7', unchanged: true, apply: writing('zod', '4.6.7') }),
    changeOf({
      name: 'ghcr.io/gitleaks/gitleaks',
      from: 'v8.30.1',
      to: 'v8.30.1',
      unchanged: true,
      apply: writing('ghcr.io/gitleaks/gitleaks', 'v8.30.1'),
    }),
  ]
  let refreshedAfter = -1
  applyChanges(changes, () => {
    refreshedAfter = written.length
  })
  expect(Object.fromEntries(branch)).toEqual({ zod: '4.6.7', jose: '6.3.1', 'ghcr.io/gitleaks/gitleaks': 'v8.31.0' })
  expect(written).toHaveLength(changes.length)
  expect(refreshedAfter).toBe(changes.length)
})

test('the checksums come from the release file, and a platform missing from it fails the lookup', () => {
  const assets = {
    linux_amd64: 'cosign-linux-amd64',
    linux_arm64: 'cosign-linux-arm64',
    darwin_amd64: 'cosign-darwin-amd64',
    darwin_arm64: 'cosign-darwin-arm64',
  }
  const file = Object.values(assets)
    .map((asset, index) => `${String(index).repeat(64)}  ${asset}`)
    .join('\n')
  expect(checksumsIn(file, assets).darwin_amd64).toBe('2'.repeat(64))
  expect(() => checksumsIn(file, { ...assets, linux_arm64: 'cosign-linux-riscv' })).toThrow(
    'The release lists no checksum for cosign-linux-riscv',
  )
})

test('the title leads with the major change and the table flags it', () => {
  const react = groupOf('react')
  const changes = [
    changeOf({ name: 'react', from: '19.3.0', to: '19.3.1' }),
    changeOf({ name: 'react-router', from: '7.18.8', to: '8.5.5', links: ['[8.5.5](https://example.test)'] }),
  ]
  expect(titleOf(react, changes)).toBe('build: React: react-router 7.18.8 → 8.5.5 and 1 more (major)')
  const body = bodyOf(react, changes)
  expect(body).toContain('| Package | Change | Major |')
  expect(body).toContain('| `react` | 19.3.0 → 19.3.1 |  |')
  expect(body).toContain('| `react-router` | 7.18.8 → 8.5.5 | **major** |')
  expect(body).toContain('- `react-router`: [8.5.5](https://example.test)')
  expect(body).toContain('- [ ] Open the app and use the main screens')
  expect(titleOf(react, changes.slice(0, 1))).toBe('build: React: react 19.3.0 → 19.3.1')
})

test('a base image refresh names the rebuilt images and marks them as rebuilds', () => {
  const refresh = groupOf('image-refresh')
  const changes = ['caddy', 'node', 'postgres'].map((name) =>
    changeOf({ name, from: '1.0 `aaaaaaaa`', to: '`bbbbbbbb`', rebuild: true }),
  )
  expect(titleOf(refresh, changes)).toBe('build: Base image refresh: caddy, node and 1 more')
  expect(bodyOf(refresh, changes)).toContain('| `caddy` | 1.0 `aaaaaaaa` → `bbbbbbbb` | rebuild |')
})

test('a failed lookup leaves its pull request open, and only an up-to-date group closes one', () => {
  const changes = [changeOf({ name: 'react', from: '19.3.0', to: '19.3.1' })]
  expect(stepOf({ failed: true, changes: [], hasOpenPullRequest: true, hasWorkflowToken: true })).toBe('skip-failed')
  expect(stepOf({ failed: false, changes: [], hasOpenPullRequest: true, hasWorkflowToken: true })).toBe('close')
  expect(stepOf({ failed: false, changes: [], hasOpenPullRequest: false, hasWorkflowToken: true })).toBe('nothing')
  expect(stepOf({ failed: false, changes, hasOpenPullRequest: true, hasWorkflowToken: false })).toBe('open-or-update')
})

test('a change to a workflow file waits for PIN_BUMPS_TOKEN, since the default token cannot push one', () => {
  const action = [
    changeOf({ name: 'actions/checkout', from: 'v7.0.1', to: 'v7.1.0', files: ['.github/workflows/ci.yml'] }),
  ]
  expect(stepOf({ failed: false, changes: action, hasOpenPullRequest: false, hasWorkflowToken: false })).toBe(
    'needs-token',
  )
  expect(stepOf({ failed: false, changes: action, hasOpenPullRequest: false, hasWorkflowToken: true })).toBe(
    'open-or-update',
  )
})

test('the harness branches keep their names, so a harness pull request already open carries on', () => {
  expect(branchOf('harness-claude-code')).toBe('deps/harness-claude-code')
  expect(branchOf('react')).toBe('deps/react')
  expect(new Set(groups.map((group) => group.id)).size).toBe(groups.length)
})

test('merging develop into an open bump branch resolves conflicts in the group files only', () => {
  const files = ['apps/host/src/harnesses.json', 'bun.lock']
  expect(conflictsOutside(['bun.lock'], files)).toEqual([])
  expect(conflictsOutside(['bun.lock', 'apps/host/src/main.ts'], files)).toEqual(['apps/host/src/main.ts'])
})

test('a lockfile that changed on its own, such as one taken from develop in a merge conflict, is regenerated', () => {
  const manifests = ['package.json', 'apps/host/package.json', 'apps/web/package.json']
  expect(lockfilesToRegenerate(['apps/agent/pi/package-lock.json'], manifests)).toEqual({
    workspace: false,
    host: false,
    npmDirectories: ['apps/agent/pi'],
  })
  expect(lockfilesToRegenerate(['bun.lock'], manifests)).toEqual({ workspace: true, host: true, npmDirectories: [] })
  expect(lockfilesToRegenerate(['apps/host/bun.lock'], manifests).host).toBe(true)
  expect(lockfilesToRegenerate(['apps/web/package.json', 'apps/agent/browser/package.json'], manifests)).toEqual({
    workspace: true,
    host: true,
    npmDirectories: ['apps/agent/browser'],
  })
  expect(lockfilesToRegenerate(['README.md', '.github/workflows/ci.yml'], manifests)).toEqual({
    workspace: false,
    host: false,
    npmDirectories: [],
  })
})

test('a group owns the lockfiles its manifests regenerate, so a conflict in them takes develop and is rebuilt', () => {
  const manifests = ['package.json', 'apps/web/package.json', 'packages/db/package.json']
  const zero = [
    changeOf({ name: 'rocicorp/zero', from: '1.9.0', to: '1.13.0', files: ['infra/docker-compose.yml'] }),
    changeOf({ name: '@rocicorp/zero', from: '1.9.0', to: '1.13.0', files: ['packages/db/package.json', 'bun.lock'] }),
  ]
  expect(filesOwnedBy(zero, manifests)).toEqual([
    'infra/docker-compose.yml',
    'packages/db/package.json',
    'bun.lock',
    'apps/host/bun.lock',
  ])
  const node = [changeOf({ name: 'node', from: '24', to: '26', files: ['apps/agent/Dockerfile', 'package.json'] })]
  expect(filesOwnedBy(node, manifests)).toContain('apps/host/bun.lock')
  const pi = [changeOf({ name: 'pi', from: '1.10.0', to: '1.12.0', files: ['apps/agent/pi/package.json'] })]
  expect(filesOwnedBy(pi, manifests)).toEqual(['apps/agent/pi/package.json', 'apps/agent/pi/package-lock.json'])
  const caddy = [changeOf({ name: 'caddy', from: '2.11.2', to: '2.11.9', files: ['deploy/compose.prod.yml'] })]
  expect(filesOwnedBy(caddy, manifests)).toEqual(['deploy/compose.prod.yml'])
})
