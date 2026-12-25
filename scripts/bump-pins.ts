import { chmodSync, cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ToolName, ToolPlatform } from '../apps/cli/src/tools.ts'

const repositoryRoot = new URL('../', import.meta.url).pathname
const baseBranch = 'develop'
const harnessesFile = 'apps/host/src/harnesses.json'
const hostManifestFile = 'apps/host/package.json'
const toolsFile = 'apps/cli/src/tools.ts'
export const npmLockedDirectories = ['apps/agent/pi', 'apps/agent/browser']
export const filesWithoutPins = ['apps/host/src/commands.test.ts']

export type Change = {
  name: string
  from: string
  to: string
  rebuild?: boolean
  unchanged?: boolean
  links: string[]
  files: string[]
  apply: () => void
}

export const pendingOf = (changes: Change[]) => changes.filter((change) => !change.unchanged)

const keptAt = (name: string, value: string, files: string[], apply: () => void): Change => ({
  name,
  from: value,
  to: value,
  unchanged: true,
  links: [],
  files,
  apply,
})

const readText = (file: string) => readFileSync(join(repositoryRoot, file), 'utf8')
const writeText = (file: string, text: string) => writeFileSync(join(repositoryRoot, file), text)
const readJson = <Shape>(file: string): Shape => JSON.parse(readText(file))
const writeJson = (file: string, value: unknown) => writeText(file, `${JSON.stringify(value, null, 2)}\n`)
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
const shortDigest = (digest: string) => digest.replace('sha256:', '').slice(0, 8)

const run = (command: string[], options: { cwd?: string; stdin?: string } = {}) => {
  const result = Bun.spawnSync(command, {
    cwd: options.cwd ?? repositoryRoot,
    stdin: options.stdin === undefined ? 'ignore' : Buffer.from(options.stdin),
    stdout: 'pipe',
    stderr: 'inherit',
  })
  if (result.exitCode !== 0) throw new Error(`${command.slice(0, 3).join(' ')} exited with ${result.exitCode}`)
  return result.stdout.toString().trim()
}

const runAsync = async (command: string[]) => {
  const child = Bun.spawn(command, { cwd: repositoryRoot, stdout: 'pipe', stderr: 'pipe' })
  const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited])
  if (exitCode !== 0) throw new Error(`${command.slice(0, 3).join(' ')} exited with ${exitCode}`)
  return output
}

const trackedFiles = (pathspec: string[]) =>
  run(['git', 'ls-files', ...pathspec])
    .split('\n')
    .filter(Boolean)

export const isStable = (version: string) => /^\d+\.\d+\.\d+$/.test(version)
const channelOf = (version: string) => version.match(/^(\d+\.\d+\.\d+-[a-z]+)\.\d+$/i)?.[1]
const numbersOf = (version: string) => version.match(/\d+/g)?.map(Number) ?? []

export const compareNumbers = (left: string, right: string) => {
  const [a, b] = [numbersOf(left), numbersOf(right)]
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? -1) - (b[index] ?? -1)
    if (difference !== 0) return difference
  }
  return 0
}

export const isMajorChange = (from: string, to: string) => {
  const [a, b] = [numbersOf(from), numbersOf(to)]
  const leading = Math.max(
    a.findIndex((part) => part !== 0),
    0,
  )
  return a.slice(0, leading + 1).join('.') !== b.slice(0, leading + 1).join('.')
}

export type Registry = { versions: string[]; latest: string; deprecated: string[] }

const isWithinLatest = (version: string, latest: string) => !isStable(latest) || Bun.semver.order(version, latest) <= 0

export const publishedAfter = ({ versions, latest, deprecated }: Registry, pinned: string) => {
  const channel = channelOf(pinned)
  return versions
    .filter(
      (version) =>
        !deprecated.includes(version) &&
        Bun.semver.order(version, pinned) > 0 &&
        (isStable(version) ? isWithinLatest(version, latest) : channel !== undefined && channelOf(version) === channel),
    )
    .sort(Bun.semver.order)
}

export const tagShapeOf = (tag: string) => new RegExp(`^${escaped(tag).replace(/\d+/g, '\\d+')}$`)

export const newerTagsOf = (
  tags: string[],
  pinned: string,
  { sameMajor = false, isAllowed = () => true }: { sameMajor?: boolean; isAllowed?: (tag: string) => boolean } = {},
) => {
  const shape = tagShapeOf(pinned)
  return tags
    .filter(
      (tag) =>
        shape.test(tag) &&
        compareNumbers(tag, pinned) > 0 &&
        (!sameMajor || numbersOf(tag)[0] === numbersOf(pinned)[0]) &&
        isAllowed(tag),
    )
    .sort(compareNumbers)
}

export const isDigest = (digest: string | null | undefined): digest is string =>
  typeof digest === 'string' && /^sha256:[0-9a-f]{64}$/.test(digest)

const memoized = <Value>(load: (key: string) => Promise<Value>) => {
  const cache = new Map<string, Promise<Value>>()
  return (key: string) => {
    const cached = cache.get(key) ?? load(key)
    cache.set(key, cached)
    return cached
  }
}

const npmRegistryOf = memoized(async (name: string): Promise<Registry> => {
  const response = await fetch(`https://registry.npmjs.org/${name}`, {
    headers: { accept: 'application/vnd.npm.install-v1+json' },
  })
  if (!response.ok) throw new Error(`npm answered ${response.status} for ${name}`)
  const document = (await response.json()) as {
    versions: Record<string, { deprecated?: string }>
    'dist-tags': { latest: string }
  }
  return {
    versions: Object.keys(document.versions),
    latest: document['dist-tags'].latest,
    deprecated: Object.entries(document.versions)
      .filter(([, manifest]) => manifest.deprecated)
      .map(([version]) => version),
  }
})

export const registryLocationOf = (repository: string) => {
  const [first = '', ...rest] = repository.split('/')
  if (first.includes('.')) return { host: first, path: rest.join('/') }
  return { host: 'registry-1.docker.io', path: rest.length === 0 ? `library/${first}` : repository }
}

const bearerTokenFor = async (challenge: string) => {
  const field = (key: string) => challenge.match(new RegExp(`${key}="([^"]+)"`))?.[1]
  const realm = field('realm')
  if (!realm) throw new Error('the registry asked for credentials without saying where to get a token')
  const url = new URL(realm)
  for (const key of ['service', 'scope']) {
    const value = field(key)
    if (value) url.searchParams.set(key, value)
  }
  const response = await fetch(url)
  if (!response.ok) throw new Error(`the registry token service answered ${response.status}`)
  const body = (await response.json()) as { token?: string; access_token?: string }
  return body.token ?? body.access_token ?? ''
}

const registryFetch = async (url: string, init: RequestInit = {}) => {
  const response = await fetch(url, init)
  if (response.status !== 401) return response
  const token = await bearerTokenFor(response.headers.get('www-authenticate') ?? '')
  return fetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${token}` } })
}

const imageTagsOf = memoized(async (repository: string) => {
  const { host, path } = registryLocationOf(repository)
  const tags: string[] = []
  let next: string | undefined = `/v2/${path}/tags/list?n=1000`
  while (next) {
    const response = await registryFetch(`https://${host}${next}`)
    if (!response.ok) throw new Error(`${host} answered ${response.status} for the tags of ${repository}`)
    tags.push(...(((await response.json()) as { tags?: string[] }).tags ?? []))
    next = response.headers.get('link')?.match(/<([^>]+)>;\s*rel="next"/)?.[1]
  }
  return tags
})

const manifestTypes = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ')

const imageDigestOf = async (repository: string, tag: string) => {
  const { host, path } = registryLocationOf(repository)
  const response = await registryFetch(`https://${host}/v2/${path}/manifests/${tag}`, {
    method: 'HEAD',
    headers: { accept: manifestTypes },
  })
  if (!response.ok) throw new Error(`${host} answered ${response.status} for ${repository}:${tag}`)
  const digest = response.headers.get('docker-content-digest')
  if (!isDigest(digest)) throw new Error(`${host} gave no valid digest for ${repository}:${tag}`)
  return digest
}

const gitTagsOf = memoized(async (repository: string) => {
  const output = await runAsync(['git', 'ls-remote', '--tags', `https://github.com/${repository}`])
  const commits = new Map<string, string>()
  for (const line of output.split('\n').filter(Boolean)) {
    const [commit = '', reference = ''] = line.split('\t')
    const tag = reference.replace('refs/tags/', '')
    if (tag.endsWith('^{}')) commits.set(tag.slice(0, -3), commit)
    else if (!commits.has(tag)) commits.set(tag, commit)
  }
  return commits
})

const nodeLtsVersions = memoized(async () => {
  const response = await fetch('https://nodejs.org/dist/index.json')
  if (!response.ok) throw new Error(`nodejs.org answered ${response.status} for its release index`)
  const releases = (await response.json()) as { version: string; lts: string | false }[]
  return new Set(releases.filter((release) => release.lts !== false).map((release) => release.version.slice(1)))
})

export type ImageReference = { file: string; repository: string; tag: string; digest: string }

const taggedImage = /(?<![\w./-])([a-z0-9][a-z0-9._/-]*):([A-Za-z0-9._-]+)@(sha256:[0-9a-f]{64})/g
const untaggedImage = /(?<![\w./:-])([a-z0-9][a-z0-9._/-]*)@sha256:[0-9a-f]{64}/g

export const imageReferencesIn = (file: string, text: string) => ({
  tagged: [...text.matchAll(taggedImage)].map(
    ([, repository = '', tag = '', digest = '']): ImageReference => ({ file, repository, tag, digest }),
  ),
  untagged: [...text.matchAll(untaggedImage)].map(([, repository = '']) => `${file}: ${repository}`),
})

const filesWithDigests = () =>
  run(['git', 'grep', '-l', '-E', '@sha256:[0-9a-f]{64}'])
    .split('\n')
    .filter((file) => file && !filesWithoutPins.includes(file))

export const imagePinsOf = (references: ImageReference[]) => {
  const pins = new Map<string, { tag: string; digest: string; files: string[] }>()
  for (const { file, repository, tag, digest } of references) {
    const pin = pins.get(repository) ?? { tag, digest, files: [] }
    if (pin.tag !== tag || pin.digest !== digest)
      throw new Error(`${repository} is pinned to two versions: ${pin.tag} in ${pin.files[0]} and ${tag} in ${file}`)
    if (!pin.files.includes(file)) pin.files.push(file)
    pins.set(repository, pin)
  }
  return pins
}

export const repositoryImagePins = () => {
  const found = filesWithDigests().map((file) => imageReferencesIn(file, readText(file)))
  const untagged = found.flatMap((references) => references.untagged)
  if (untagged.length > 0)
    throw new Error(
      `An image is pinned by digest without its version, so nothing can follow it: ${untagged.join(', ')}`,
    )
  return imagePinsOf(found.flatMap((references) => references.tagged))
}

export type GroupId =
  | 'harness-claude-code'
  | 'harness-codex'
  | 'harness-pi'
  | 'playwright'
  | 'bun'
  | 'node'
  | 'zero'
  | 'bifrost'
  | 'postgres'
  | 'images'
  | 'tools'
  | 'github-actions'
  | 'react'
  | 'drizzle'
  | 'opentelemetry'
  | 'markdown'
  | 'ui'
  | 'build'
  | 'libraries'
  | 'image-refresh'

type ImageRule = {
  group: GroupId
  sameMajor?: boolean
  versionsFromTool?: ToolName
  digestRefreshGroup?: GroupId
  releaseUrlOf?: (tag: string) => string
}

export const imageRules: Record<string, ImageRule> = {
  'oven/bun': {
    group: 'bun',
    releaseUrlOf: (tag) => `https://github.com/oven-sh/bun/releases/tag/bun-v${tag.split('-')[0]}`,
  },
  node: { group: 'node', releaseUrlOf: (tag) => `https://nodejs.org/en/blog/release/v${tag.split('-')[0]}` },
  postgres: {
    group: 'postgres',
    sameMajor: true,
    releaseUrlOf: (tag) => `https://www.postgresql.org/docs/release/${tag}/`,
  },
  'rocicorp/zero': { group: 'zero' },
  'maximhq/bifrost': { group: 'bifrost' },
  caddy: { group: 'images', releaseUrlOf: (tag) => `https://github.com/caddyserver/caddy/releases/tag/v${tag}` },
  'cloudflare/cloudflared': {
    group: 'images',
    releaseUrlOf: (tag) => `https://github.com/cloudflare/cloudflared/releases/tag/${tag}`,
  },
  docker: { group: 'images' },
  'gcr.io/distroless/cc-debian12': { group: 'images' },
  'dexidp/dex': { group: 'images', releaseUrlOf: (tag) => `https://github.com/dexidp/dex/releases/tag/${tag}` },
  'ghcr.io/letsencrypt/pebble': {
    group: 'images',
    releaseUrlOf: (tag) => `https://github.com/letsencrypt/pebble/releases/tag/v${tag}`,
  },
  'ghcr.io/opentofu/opentofu': { group: 'tools', versionsFromTool: 'tofu' },
  'ghcr.io/sigstore/cosign/cosign': { group: 'tools', versionsFromTool: 'cosign' },
  'ghcr.io/gitleaks/gitleaks': {
    group: 'github-actions',
    digestRefreshGroup: 'github-actions',
    releaseUrlOf: (tag) => `https://github.com/gitleaks/gitleaks/releases/tag/${tag}`,
  },
}

export const unfollowedImages = (repositories: string[]) =>
  repositories.filter((repository) => !(repository in imageRules))

const imageReferencePattern = (repository: string) =>
  new RegExp(`(?<![\\w./-])${escaped(repository)}:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}`, 'g')

const writeImage = (repository: string, tag: string, digest: string) => {
  const files = filesWithDigests().filter((file) => imageReferencePattern(repository).test(readText(file)))
  if (files.length === 0) throw new Error(`No file pins ${repository} any more`)
  for (const file of files)
    writeText(file, readText(file).replace(imageReferencePattern(repository), `${repository}:${tag}@${digest}`))
}

type ImageLookup = { repository: string; kept: Change; versionChange?: Change; refresh?: Change }

const imageChange = (
  repository: string,
  pin: { tag: string; digest: string; files: string[] },
  to: { tag: string; digest: string; published: string[] },
): Change => ({
  name: repository,
  from: pin.tag,
  to: to.tag,
  links: to.published.map((tag) => {
    const url = imageRules[repository]?.releaseUrlOf?.(tag)
    return url ? `[${tag}](${url})` : tag
  }),
  files: pin.files,
  apply: () => writeImage(repository, to.tag, to.digest),
})

const refreshChange = (repository: string, pin: { tag: string; digest: string; files: string[] }, digest: string) => ({
  name: repository,
  from: `${pin.tag} \`${shortDigest(pin.digest)}\``,
  to: `\`${shortDigest(digest)}\``,
  rebuild: true,
  links: [],
  files: pin.files,
  apply: () => writeImage(repository, pin.tag, digest),
})

const allowedTagsOf = async (repository: string): Promise<(tag: string) => boolean> => {
  if (repository === 'node') {
    const lts = await nodeLtsVersions('')
    return (tag) => lts.has(numbersOf(tag).slice(0, 3).join('.'))
  }
  if (repository === 'rocicorp/zero') {
    const published = new Set((await npmRegistryOf('@rocicorp/zero')).versions)
    return (tag) => published.has(tag)
  }
  return () => true
}

const lookUpImage = async (
  repository: string,
  pin: { tag: string; digest: string; files: string[] },
): Promise<ImageLookup> => {
  const rule = imageRules[repository]
  if (!rule) throw new Error(`No pin follows ${repository}`)
  const kept = keptAt(repository, pin.tag, pin.files, () => writeImage(repository, pin.tag, pin.digest))
  if (!rule.versionsFromTool) {
    const newer = newerTagsOf(await imageTagsOf(repository), pin.tag, {
      sameMajor: rule.sameMajor,
      isAllowed: await allowedTagsOf(repository),
    })
    const latest = newer.at(-1)
    if (latest)
      return {
        repository,
        kept,
        versionChange: imageChange(repository, pin, {
          tag: latest,
          digest: await imageDigestOf(repository, latest),
          published: newer,
        }),
      }
  }
  const digest = await imageDigestOf(repository, pin.tag)
  return { repository, kept, refresh: digest === pin.digest ? undefined : refreshChange(repository, pin, digest) }
}

export type TextEdit = { file: string; pattern: RegExp; replacementOf: (version: string) => string }

export const applyTextEdit = (text: string, { file, pattern, replacementOf }: TextEdit, version: string) => {
  const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`)
  if (!global.test(text)) throw new Error(`${file} no longer names the version where ${pattern} expects it`)
  return text.replace(global, replacementOf(version))
}

const applyTextEdits = (edits: TextEdit[], version: string) => {
  for (const edit of edits) writeText(edit.file, applyTextEdit(readText(edit.file), edit, version))
}

const majorOf = (version: string) => version.split('.')[0] ?? version
const minorOf = (version: string) => version.split('.').slice(0, 2).join('.')
const bunVersionOfTag = (tag: string) => tag.replace(/-slim$/, '')

export const bunTextEdits: TextEdit[] = [
  {
    file: '.github/actions/setup/action.yml',
    pattern: /bun-version: \d+\.\d+\.\d+/,
    replacementOf: (version) => `bun-version: ${version}`,
  },
  { file: '.spyria/setup.sh', pattern: /= \d+\.\d+\.\d+ \]/, replacementOf: (version) => `= ${version} ]` },
  { file: '.spyria/setup.sh', pattern: /bun@\d+\.\d+\.\d+/, replacementOf: (version) => `bun@${version}` },
  { file: 'README.md', pattern: /Bun \d+\.\d+\.\d+/, replacementOf: (version) => `Bun ${version}` },
  {
    file: 'docs/guides/development.md',
    pattern: /\| Bun \| \d+\.\d+\.\d+ \|/,
    replacementOf: (version) => `| Bun | ${version} |`,
  },
  { file: 'AGENTS.md', pattern: /Stack: Bun \d+\.\d+\b/, replacementOf: (version) => `Stack: Bun ${minorOf(version)}` },
]

const enginesOf = (version: string) => `>=${majorOf(version)} <${Number(majorOf(version)) + 1}`

export const nodeTextEdits: TextEdit[] = [
  { file: '.node-version', pattern: /^\d+$/m, replacementOf: majorOf },
  {
    file: 'package.json',
    pattern: /"node": ">=\d+ <\d+"/,
    replacementOf: (version) => `"node": "${enginesOf(version)}"`,
  },
  {
    file: 'README.md',
    pattern: /Node \d+ and Docker/,
    replacementOf: (version) => `Node ${majorOf(version)} and Docker`,
  },
  {
    file: 'docs/guides/development.md',
    pattern: /\| Node \| \d+ \|/,
    replacementOf: (version) => `| Node | ${majorOf(version)} |`,
  },
  {
    file: 'docs/guides/development.md',
    pattern: /allows `>=\d+ <\d+`/,
    replacementOf: (version) => `allows \`${enginesOf(version)}\``,
  },
]

const withTextEdits = (change: Change, edits: TextEdit[], versionOf: (tag: string) => string): Change => ({
  ...change,
  files: [...new Set([...change.files, ...edits.map((edit) => edit.file)])],
  apply: () => {
    change.apply()
    applyTextEdits(edits, versionOf(change.to))
  },
})

const dependencyFields = ['dependencies', 'devDependencies', 'optionalDependencies'] as const
type Manifest = Partial<Record<(typeof dependencyFields)[number], Record<string, string>>>

const workspaceManifestFiles = () =>
  trackedFiles(['package.json', 'apps/*/package.json', 'packages/*/package.json']).filter(
    (file) => !npmLockedDirectories.some((directory) => file.startsWith(`${directory}/`)),
  )

export const workspaceDependencies = () => {
  const pins = new Map<string, { version: string; files: string[] }>()
  for (const file of workspaceManifestFiles())
    for (const field of dependencyFields)
      for (const [name, version] of Object.entries(readJson<Manifest>(file)[field] ?? {})) {
        if (version.startsWith('workspace:')) continue
        const pin = pins.get(name) ?? { version, files: [] }
        if (pin.version !== version)
          throw new Error(`${name} is pinned to ${pin.version} in ${pin.files[0]} and to ${version} in ${file}`)
        pin.files.push(file)
        pins.set(name, pin)
      }
  return pins
}

const setManifestVersion = (file: string, name: string, version: string) => {
  const manifest = readJson<Manifest>(file)
  let found = false
  for (const field of dependencyFields) {
    const dependencies = manifest[field]
    if (dependencies?.[name] === undefined) continue
    dependencies[name] = version
    found = true
  }
  if (found) writeJson(file, manifest)
  return found
}

const writeNpmVersion = (name: string, version: string, files: string[]) => {
  const written = files.filter((file) => setManifestVersion(file, name, version))
  if (written.length === 0) throw new Error(`No manifest depends on ${name} any more`)
}

export const releaseTagUrls: Record<string, string> = {
  '@anthropic-ai/claude-code': 'https://github.com/anthropics/claude-code/releases/tag/v',
  '@agentclientprotocol/claude-agent-acp': 'https://github.com/agentclientprotocol/claude-agent-acp/releases/tag/v',
  '@openai/codex': 'https://github.com/openai/codex/releases/tag/rust-v',
  '@agentclientprotocol/codex-acp': 'https://github.com/agentclientprotocol/codex-acp/releases/tag/v',
  '@earendil-works/pi-coding-agent': 'https://github.com/earendil-works/pi/releases/tag/v',
}

const npmLinkOf = (name: string, version: string) =>
  `[${version}](${releaseTagUrls[name] ? `${releaseTagUrls[name]}${version}` : `https://www.npmjs.com/package/${name}/v/${version}`})`

const npmChange = async (
  name: string,
  pinned: string,
  files: string[],
  write: (version: string) => void,
  isAllowed: (version: string) => boolean = () => true,
): Promise<Change> => {
  const published = publishedAfter(await npmRegistryOf(name), pinned).filter(isAllowed)
  const latest = published.at(-1)
  if (!latest) return keptAt(name, pinned, files, () => write(pinned))
  return {
    name,
    from: pinned,
    to: latest,
    links: published.map((version) => npmLinkOf(name, version)),
    files,
    apply: () => write(latest),
  }
}

const workspaceNpmChange = (name: string, pin: { version: string; files: string[] }) =>
  npmChange(name, pin.version, [...pin.files, 'bun.lock', 'apps/host/bun.lock'], (version) =>
    writeNpmVersion(name, version, workspaceManifestFiles()),
  )

const npmLockedChange = (directory: string, name: string, pinned: string, isAllowed?: (version: string) => boolean) =>
  npmChange(
    name,
    pinned,
    [`${directory}/package.json`, `${directory}/package-lock.json`],
    (version) => writeNpmVersion(name, version, [`${directory}/package.json`]),
    isAllowed,
  )

type HarnessPins = Record<'claude-code' | 'codex', { packages: Record<string, string> }>

const harnessChanges = async (harness: 'claude-code' | 'codex') => {
  const packages = readJson<HarnessPins>(harnessesFile)[harness].packages
  return Promise.all(
    Object.entries(packages).map(([name, pinned]) =>
      npmChange(name, pinned, [harnessesFile], (version) => {
        const pins = readJson<HarnessPins>(harnessesFile)
        pins[harness].packages[name] = version
        writeJson(harnessesFile, pins)
      }),
    ),
  )
}

const lockedDependenciesOf = (directory: string) =>
  readJson<{ dependencies: Record<string, string> }>(`${directory}/package.json`).dependencies

export const lockstepPackages: Record<string, GroupId> = {
  '@playwright/test': 'playwright',
  '@rocicorp/zero': 'zero',
  '@types/bun': 'bun',
}

export const npmFamilies: [GroupId, RegExp][] = [
  [
    'react',
    /^(react|react-dom|react-router|@types\/react|@types\/react-dom|babel-plugin-react-compiler|@vitejs\/plugin-react|@babel\/core|@rolldown\/plugin-babel)$/,
  ],
  ['drizzle', /^drizzle-/],
  ['opentelemetry', /^@opentelemetry\//],
  ['markdown', /^(react-markdown|remark-.+|mdast-.+|micromark-.+|hast-.+|@types\/(hast|mdast)|highlight\.js)$/],
  ['ui', /^(@radix-ui\/.+|lucide-react|simple-icons|@fontsource(-variable)?\/.+|tailwindcss|@tailwindcss\/.+)$/],
  ['build', /^(@biomejs\/biome|typescript|vite|dependency-cruiser|@swc\/core)$/],
]

export const npmGroupOf = (name: string): GroupId =>
  lockstepPackages[name] ?? npmFamilies.find(([, family]) => family.test(name))?.[0] ?? 'libraries'

const workspaceFamilyChanges = (group: GroupId) =>
  Promise.all(
    [...workspaceDependencies()]
      .filter(([name]) => npmGroupOf(name) === group && !(name in lockstepPackages))
      .map(([name, pin]) => workspaceNpmChange(name, pin)),
  )

const playwrightChanges = async () => {
  const browserPins = lockedDependenciesOf('apps/agent/browser')
  const testPin = workspaceDependencies().get('@playwright/test')
  if (!testPin) throw new Error('No manifest depends on @playwright/test any more')
  const testVersions = new Set((await npmRegistryOf('@playwright/test')).versions)
  const core = await npmLockedChange(
    'apps/agent/browser',
    'playwright-core',
    browserPins['playwright-core'] ?? '',
    (version) => testVersions.has(version),
  )
  const test: Change = {
    ...core,
    name: '@playwright/test',
    from: testPin.version,
    links: [],
    files: [...testPin.files, 'bun.lock'],
    apply: () => writeNpmVersion('@playwright/test', core.to, workspaceManifestFiles()),
  }
  return [core, test]
}

const zeroNpmChange = (image: Change): Change => {
  const pin = workspaceDependencies().get('@rocicorp/zero')
  if (!pin) throw new Error('No manifest depends on @rocicorp/zero any more')
  return {
    name: '@rocicorp/zero',
    from: pin.version,
    to: image.to,
    unchanged: image.unchanged,
    links: [],
    files: [...pin.files, 'bun.lock'],
    apply: () => writeNpmVersion('@rocicorp/zero', image.to, workspaceManifestFiles()),
  }
}

const toolPlatforms: ToolPlatform[] = ['linux_amd64', 'linux_arm64', 'darwin_amd64', 'darwin_arm64']
const toolSources: Record<
  ToolName,
  {
    repository: string
    versionConstant: string
    checksumsOf: (version: string) => string
    assetOf: (version: string, platform: ToolPlatform) => string
  }
> = {
  tofu: {
    repository: 'opentofu/opentofu',
    versionConstant: 'tofuVersion',
    checksumsOf: (version) => `tofu_${version}_SHA256SUMS`,
    assetOf: (version, platform) => `tofu_${version}_${platform}.zip`,
  },
  cosign: {
    repository: 'sigstore/cosign',
    versionConstant: 'cosignVersion',
    checksumsOf: () => 'cosign_checksums.txt',
    assetOf: (_version, platform) => `cosign-${platform.replace('_', '-')}`,
  },
}

export const checksumsIn = (text: string, assets: Record<ToolPlatform, string>) => {
  const byAsset = new Map(
    text
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .map(([checksum = '', asset = '']) => [asset.replace(/^\*/, ''), checksum]),
  )
  return Object.fromEntries(
    toolPlatforms.map((platform) => {
      const checksum = byAsset.get(assets[platform])
      if (!checksum || !/^[0-9a-f]{64}$/.test(checksum))
        throw new Error(`The release lists no checksum for ${assets[platform]}`)
      return [platform, checksum]
    }),
  ) as Record<ToolPlatform, string>
}

const toolBlockOf = (tool: ToolName) => new RegExp(`(\\n  ${tool}: \\{[\\s\\S]*?sha256: \\{)([\\s\\S]*?)(\\n    \\})`)
const toolVersionLineOf = (tool: ToolName) => new RegExp(`const ${toolSources[tool].versionConstant} = '([^']+)'`)

export const toolPinsIn = (text: string, tool: ToolName) => {
  const version = text.match(toolVersionLineOf(tool))?.[1]
  const checksums = text.match(toolBlockOf(tool))?.[2] ?? ''
  const sha256 = Object.fromEntries(
    toolPlatforms.map((platform) => [platform, checksums.match(new RegExp(`${platform}: '([0-9a-f]{64})'`))?.[1]]),
  )
  if (!version || Object.values(sha256).some((checksum) => checksum === undefined))
    throw new Error(`${toolsFile} no longer pins ${tool} where expected`)
  return { version, sha256: sha256 as Record<ToolPlatform, string> }
}

export const writeToolPins = (text: string, tool: ToolName, version: string, sha256: Record<ToolPlatform, string>) => {
  toolPinsIn(text, tool)
  const checksums = toolPlatforms.map((platform) => `\n      ${platform}: '${sha256[platform]}',`).join('')
  return text
    .replace(toolVersionLineOf(tool), `const ${toolSources[tool].versionConstant} = '${version}'`)
    .replace(toolBlockOf(tool), `$1${checksums}$3`)
}

type ToolImage = { repository: string; tag: string; digest: string; files: string[] }

const toolChangeOf = (tool: ToolName, version: string, sha256: Record<ToolPlatform, string>, images: ToolImage[]) => ({
  files: [toolsFile, ...images.flatMap((image) => image.files)],
  apply: () => {
    writeText(toolsFile, writeToolPins(readText(toolsFile), tool, version, sha256))
    for (const image of images) writeImage(image.repository, image.tag, image.digest)
  },
})

const toolChanges = async (imagePins: Map<string, { tag: string; digest: string; files: string[] }>) =>
  Promise.all(
    (Object.keys(toolSources) as ToolName[]).map(async (tool): Promise<Change> => {
      const source = toolSources[tool]
      const name = tool === 'tofu' ? 'OpenTofu' : 'cosign'
      const pinned = toolPinsIn(readText(toolsFile), tool)
      const pinnedImages = [...imagePins]
        .filter(([repository]) => imageRules[repository]?.versionsFromTool === tool)
        .map(([repository, pin]) => ({ repository, ...pin }))
      const published = [...(await gitTagsOf(source.repository)).keys()]
        .filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag))
        .map((tag) => tag.slice(1))
        .filter((version) => Bun.semver.order(version, pinned.version) > 0)
        .sort(Bun.semver.order)
      const latest = published.at(-1)
      if (!latest) {
        const kept = toolChangeOf(tool, pinned.version, pinned.sha256, pinnedImages)
        return keptAt(name, pinned.version, kept.files, kept.apply)
      }
      const download = `https://github.com/${source.repository}/releases/download/v${latest}/${source.checksumsOf(latest)}`
      const response = await fetch(download)
      if (!response.ok) throw new Error(`GitHub answered ${response.status} for the checksums of ${tool} ${latest}`)
      const assets = Object.fromEntries(toolPlatforms.map((platform) => [platform, source.assetOf(latest, platform)]))
      const sha256 = checksumsIn(await response.text(), assets as Record<ToolPlatform, string>)
      const images = await Promise.all(
        pinnedImages.map(async (image) => {
          const tag = image.tag.replace(/\d+\.\d+\.\d+/, latest)
          return { ...image, tag, digest: await imageDigestOf(image.repository, tag) }
        }),
      )
      return {
        name,
        from: pinned.version,
        to: latest,
        links: published.map(
          (version) => `[${version}](https://github.com/${source.repository}/releases/tag/v${version})`,
        ),
        ...toolChangeOf(tool, latest, sha256, images),
      }
    }),
  )

export type ActionPin = { action: string; commit: string; tag: string; files: string[] }
const actionPinPattern = /uses: ([\w.-]+\/[\w.-]+(?:\/[\w./-]+)?)@([0-9a-f]{40}) # (v[\w.]+)/g

const workflowFiles = () => [...new Set(trackedFiles(['.github/*.yml', '.github/**/*.yml']))]

export const actionPinsIn = (files: { file: string; text: string }[]) => {
  const pins = new Map<string, ActionPin>()
  for (const { file, text } of files)
    for (const [, action = '', commit = '', tag = ''] of text.matchAll(actionPinPattern)) {
      const pin = pins.get(action) ?? { action, commit, tag, files: [] }
      if (pin.commit !== commit)
        throw new Error(`${action} is pinned to two commits: in ${pin.files[0]} and in ${file}`)
      if (!pin.files.includes(file)) pin.files.push(file)
      pins.set(action, pin)
    }
  return pins
}

const actionChanges = async () => {
  const pins = actionPinsIn(workflowFiles().map((file) => ({ file, text: readText(file) })))
  return Promise.all(
    [...pins.values()].map(async (pin): Promise<Change> => {
      const repository = pin.action.split('/').slice(0, 2).join('/')
      const tags = await gitTagsOf(repository)
      const newer = newerTagsOf([...tags.keys()], pin.tag)
      const latest = newer.at(-1)
      const commit = latest ? tags.get(latest) : undefined
      const pattern = new RegExp(`uses: ${escaped(pin.action)}@[0-9a-f]{40} # v[\\w.]+`, 'g')
      const writeAction = (to: { commit: string; tag: string }) => () => {
        for (const file of workflowFiles())
          writeText(file, readText(file).replace(pattern, `uses: ${pin.action}@${to.commit} # ${to.tag}`))
      }
      if (!latest || !commit) return keptAt(pin.action, pin.tag, pin.files, writeAction(pin))
      return {
        name: pin.action,
        from: pin.tag,
        to: latest,
        links: newer.map((tag) => `[${tag}](https://github.com/${repository}/releases/tag/${tag})`),
        files: pin.files,
        apply: writeAction({ commit, tag: latest }),
      }
    }),
  )
}

type Context = {
  imagePins: Map<string, { tag: string; digest: string; files: string[] }>
  imageLookupOf: (repository: string) => Promise<ImageLookup>
}

export type Group = {
  id: GroupId
  title: string
  checklist: string[]
  changesOf: (context: Context) => Promise<(Change | undefined)[]>
}

const productionImageCheck =
  'Build the images and start the production stack on one machine: `bun run agent:build`, then `bun run smoke:prod`.'

const imageVersionChanges = async (context: Context, group: GroupId) =>
  Promise.all(
    [...context.imagePins.keys()]
      .filter((repository) => imageRules[repository]?.group === group && !imageRules[repository]?.versionsFromTool)
      .map(async (repository) => {
        const lookup = await context.imageLookupOf(repository)
        return lookup.versionChange ?? lookup.kept
      }),
  )

const imageRefreshChanges = async (context: Context, group: GroupId) =>
  Promise.all(
    [...context.imagePins.keys()]
      .filter((repository) => (imageRules[repository]?.digestRefreshGroup ?? 'image-refresh') === group)
      .map(async (repository) => {
        const lookup = await context.imageLookupOf(repository)
        return lookup.versionChange ? lookup.kept : (lookup.refresh ?? lookup.kept)
      }),
  )

const npmFamilyGroup = (id: GroupId, title: string, checklist: string[] = []): Group => ({
  id,
  title,
  checklist,
  changesOf: () => workspaceFamilyChanges(id),
})

export const groups: Group[] = [
  {
    id: 'harness-claude-code',
    title: 'Claude Code',
    checklist: [
      'On one machine, sign in to Claude Code with a real subscription (`spyria-host login claude-code`).',
      'Send one real prompt in a chat that runs on **Local · Claude Code**: it answers.',
    ],
    changesOf: () => harnessChanges('claude-code'),
  },
  {
    id: 'harness-codex',
    title: 'Codex',
    checklist: [
      'On one machine, sign in to Codex with a real ChatGPT plan (`spyria-host login codex`).',
      'Send one real prompt in a chat that runs on **Local · Codex**: it answers.',
    ],
    changesOf: () => harnessChanges('codex'),
  },
  {
    id: 'harness-pi',
    title: 'Pi',
    checklist: [
      'Rebuild the runtime image (`bun run agent:build`) and restart the server.',
      'With a real API key, send one real prompt in a chat that runs on **Spyria runtime**: it answers.',
    ],
    changesOf: () =>
      Promise.all(
        Object.entries(lockedDependenciesOf('apps/agent/pi')).map(([name, pinned]) =>
          npmLockedChange('apps/agent/pi', name, pinned),
        ),
      ),
  },
  {
    id: 'playwright',
    title: 'Playwright',
    checklist: [
      'Rebuild the runtime image (`bun run agent:build`) and restart the server.',
      'In a chat on **Spyria runtime**, ask the agent for a screenshot of a page: it shows one.',
    ],
    changesOf: playwrightChanges,
  },
  {
    id: 'bun',
    title: 'Bun',
    checklist: [productionImageCheck, 'In a dev chat, the Spyria runtime installs the new Bun (`.spyria/setup.sh`).'],
    changesOf: async (context) => [
      ...(await imageVersionChanges(context, 'bun')).map((change) =>
        withTextEdits(change, bunTextEdits, bunVersionOfTag),
      ),
      ...(await Promise.all(
        [...workspaceDependencies()]
          .filter(([name]) => lockstepPackages[name] === 'bun')
          .map(([name, pin]) => workspaceNpmChange(name, pin)),
      )),
    ],
  },
  {
    id: 'node',
    title: 'Node',
    checklist: [productionImageCheck, 'The runtime image build passes its npm version check.'],
    changesOf: async (context) =>
      (await imageVersionChanges(context, 'node')).map((change) =>
        withTextEdits(change, nodeTextEdits, (tag) => tag.split('-')[0] ?? tag),
      ),
  },
  {
    id: 'zero',
    title: 'Zero',
    checklist: [
      productionImageCheck,
      'Read the release notes for a change to permissions, the schema or the replication: none needs a migration here.',
    ],
    changesOf: async (context) =>
      (await imageVersionChanges(context, 'zero')).flatMap((change) => [change, zeroNpmChange(change)]),
  },
  {
    id: 'bifrost',
    title: 'Bifrost',
    checklist: [productionImageCheck, 'With a real API key, send one real prompt in an AI chat: it answers.'],
    changesOf: (context) => imageVersionChanges(context, 'bifrost'),
  },
  {
    id: 'postgres',
    title: 'Postgres',
    checklist: [productionImageCheck, 'Run a backup and a restore (`spyria backup`, `spyria restore`) on that stack.'],
    changesOf: (context) => imageVersionChanges(context, 'postgres'),
  },
  {
    id: 'images',
    title: 'Images',
    checklist: [productionImageCheck],
    changesOf: (context) => imageVersionChanges(context, 'images'),
  },
  {
    id: 'tools',
    title: 'OpenTofu and cosign',
    checklist: [
      productionImageCheck,
      'On a machine without OpenTofu, `spyria` downloads the new version and checks its checksum.',
    ],
    changesOf: (context) => toolChanges(context.imagePins),
  },
  {
    id: 'github-actions',
    title: 'GitHub Actions',
    checklist: ['CI on this pull request runs the new actions: every job passes.'],
    changesOf: async (context) => [
      ...(await actionChanges()),
      ...(await imageVersionChanges(context, 'github-actions')),
      ...(await imageRefreshChanges(context, 'github-actions')),
    ],
  },
  npmFamilyGroup('react', 'React', ['Open the app and use the main screens: nothing breaks.']),
  npmFamilyGroup('drizzle', 'Drizzle', ['`bun run --cwd packages/db generate` creates no migration.']),
  npmFamilyGroup('opentelemetry', 'OpenTelemetry'),
  npmFamilyGroup('markdown', 'Markdown', [
    'Send a message with a table, a code block and a link: it renders as before.',
  ]),
  npmFamilyGroup('ui', 'UI', ['Open the app in light and dark: icons, fonts and menus look as before.']),
  npmFamilyGroup('build', 'Build tools'),
  npmFamilyGroup('libraries', 'Libraries'),
  {
    id: 'image-refresh',
    title: 'Base image refresh',
    checklist: [productionImageCheck],
    changesOf: (context) => imageRefreshChanges(context, 'image-refresh'),
  },
]

export const branchOf = (group: GroupId) => `deps/${group}`

const isRebuildOnly = (changes: Change[]) => changes.every((change) => change.rebuild)
const isMajor = (change: Change) => !change.rebuild && isMajorChange(change.from, change.to)

export const titleOf = (group: Group, followed: Change[]) => {
  const changes = pendingOf(followed)
  if (isRebuildOnly(changes)) {
    const names = changes.map((change) => change.name)
    return `build: ${group.title}: ${names.slice(0, 2).join(', ')}${names.length > 2 ? ` and ${names.length - 2} more` : ''}`
  }
  const versionChanges = changes.filter((change) => !change.rebuild)
  const shown = versionChanges.find(isMajor) ?? versionChanges[0]
  if (!shown) throw new Error(`No change for ${group.title}`)
  const more = changes.length - 1
  return `build: ${group.title}: ${shown.name} ${shown.from} → ${shown.to}${more > 0 ? ` and ${more} more` : ''}${isMajor(shown) ? ' (major)' : ''}`
}

const majorColumnOf = (change: Change) => (change.rebuild ? 'rebuild' : isMajor(change) ? '**major**' : '')

export const bodyOf = (group: Group, followed: Change[]) => {
  const changes = pendingOf(followed)
  return [
    `The weekly pin check found newer versions for ${group.title}. Only stable releases count, except for a package pinned at a pre-release, which follows its channel.`,
    '',
    '| Package | Change | Major |',
    '|---|---|---|',
    ...changes.map((change) => `| \`${change.name}\` | ${change.from} → ${change.to} | ${majorColumnOf(change)} |`),
    ...(changes.some((change) => change.links.length > 0)
      ? [
          '',
          '## Release notes',
          '',
          ...changes
            .filter((change) => change.links.length > 0)
            .map((change) => `- \`${change.name}\`: ${change.links.join(', ')}`),
        ]
      : []),
    '',
    '## Before merging',
    '',
    'CI runs every check the changed files reach.',
    ...(group.checklist.length > 0 ? ['Then, by hand:', '', ...group.checklist.map((step) => `- [ ] ${step}`)] : []),
    '',
    'Nothing merges automatically. See "Pin bump pull requests" in `docs/guides/development.md`.',
  ].join('\n')
}

export const touchesWorkflows = (changes: Change[]) =>
  changes.some((change) => change.files.some((file) => file.startsWith('.github/workflows/')))

export type Step = 'skip-failed' | 'close' | 'nothing' | 'needs-token' | 'open-or-update'

export const stepOf = ({
  failed,
  changes,
  hasOpenPullRequest,
  hasWorkflowToken,
}: {
  failed: boolean
  changes: Change[]
  hasOpenPullRequest: boolean
  hasWorkflowToken: boolean
}): Step => {
  if (failed) return 'skip-failed'
  const pending = pendingOf(changes)
  if (pending.length === 0) return hasOpenPullRequest ? 'close' : 'nothing'
  if (touchesWorkflows(pending) && !hasWorkflowToken) return 'needs-token'
  return 'open-or-update'
}

export const conflictsOutside = (conflicted: string[], files: string[]) =>
  conflicted.filter((file) => !files.includes(file))

const changedFiles = () => run(['git', 'diff', '--name-only', 'HEAD']).split('\n').filter(Boolean)

const regenerateHostLock = () => {
  const folder = mkdtempSync(join(tmpdir(), 'spyria-host-lock-'))
  try {
    cpSync(join(repositoryRoot, hostManifestFile), join(folder, 'package.json'))
    const rootWorkspace = `"": {\n      "name": "${readJson<{ name: string }>('package.json').name}"`
    const rootLock = readText('bun.lock')
    if (!rootLock.includes(rootWorkspace)) throw new Error('bun.lock no longer starts with the root workspace')
    const hostWorkspace = `"": {\n      "name": "${readJson<{ name: string }>(hostManifestFile).name}"`
    writeFileSync(join(folder, 'bun.lock'), rootLock.replace(rootWorkspace, hostWorkspace))
    run(['bun', 'install', '--lockfile-only', '--ignore-scripts'], { cwd: folder })
    cpSync(join(folder, 'bun.lock'), join(repositoryRoot, 'apps/host/bun.lock'))
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

let biomeCopy: string | undefined

const keepBiomeBeforeAnyInstall = () => {
  const wrapper = realpathSync(join(repositoryRoot, 'node_modules/.bin/biome'))
  const binary = Bun.resolveSync(`@biomejs/cli-${process.platform}-${process.arch}/biome`, dirname(wrapper))
  const copy = join(mkdtempSync(join(tmpdir(), 'spyria-biome-')), 'biome')
  cpSync(binary, copy)
  chmodSync(copy, 0o755)
  biomeCopy = copy
  process.on('exit', () => rmSync(dirname(copy), { recursive: true, force: true }))
}

const biomeBeforeAnyInstall = () => {
  if (!biomeCopy) throw new Error('Biome must be kept before any install, so a package just installed never runs')
  return biomeCopy
}

export const filesOwnedBy = (changes: Change[], workspaceManifests: string[]) => {
  const files = changes.flatMap((change) => change.files)
  const lockfiles = [
    ...(files.some((file) => workspaceManifests.includes(file) || file === 'bun.lock')
      ? ['bun.lock', 'apps/host/bun.lock']
      : []),
    ...npmLockedDirectories
      .filter((directory) => files.includes(`${directory}/package.json`))
      .map((directory) => `${directory}/package-lock.json`),
  ]
  return [...new Set([...files, ...lockfiles])]
}

export const lockfilesToRegenerate = (changed: string[], workspaceManifests: string[]) => {
  const workspace = changed.some(
    (file) => workspaceManifests.includes(file) || file === 'bun.lock' || file === 'apps/host/bun.lock',
  )
  return {
    workspace,
    host: workspace,
    npmDirectories: npmLockedDirectories.filter(
      (directory) =>
        changed.includes(`${directory}/package.json`) || changed.includes(`${directory}/package-lock.json`),
    ),
  }
}

const refreshLockfiles = () => {
  const regenerate = lockfilesToRegenerate(changedFiles(), workspaceManifestFiles())
  if (regenerate.workspace) run(['bun', 'install', '--ignore-scripts'])
  if (regenerate.host) regenerateHostLock()
  for (const directory of regenerate.npmDirectories)
    run(['npm', 'install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: join(repositoryRoot, directory),
    })
  const formatted = changedFiles().filter((file) => /\.(ts|json)$/.test(file))
  if (formatted.length > 0)
    run([biomeBeforeAnyInstall(), 'format', '--write', '--no-errors-on-unmatched', ...formatted])
}

export const applyChanges = (changes: Change[], afterWriting: () => void = refreshLockfiles) => {
  for (const change of [...changes.filter((change) => change.unchanged), ...pendingOf(changes)]) change.apply()
  afterWriting()
}

const openPullRequestOf = (branch: string) =>
  run([
    ...['gh', 'pr', 'list', '--head', branch, '--base', baseBranch, '--state', 'open'],
    ...['--json', 'number', '--jq', '.[0].number // empty'],
  ]) || undefined

const isMerging = () =>
  Bun.spawnSync(['git', 'rev-parse', '--quiet', '--verify', 'MERGE_HEAD'], { cwd: repositoryRoot }).exitCode === 0

const mergeBaseBranch = (branch: string, files: string[]) => {
  const merge = Bun.spawnSync(['git', 'merge', '--quiet', '--no-commit', '--no-ff', `origin/${baseBranch}`], {
    cwd: repositoryRoot,
    stdout: 'ignore',
    stderr: 'inherit',
  })
  if (merge.exitCode === 0) return
  const conflicted = run(['git', 'diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean)
  const unresolvable = conflictsOutside(conflicted, files)
  if (conflicted.length === 0 || unresolvable.length > 0) {
    if (isMerging()) run(['git', 'merge', '--abort'])
    throw new Error(
      `${branch} does not merge ${baseBranch}: resolve ${unresolvable.join(', ') || 'the merge'} on the branch by hand`,
    )
  }
  run(['git', 'checkout', '--theirs', '--', ...conflicted])
}

const pushesWithPersonalToken = process.env.PIN_BUMPS_PERSONAL_TOKEN === 'true'

const openOrUpdatePullRequest = (group: Group, changes: Change[]) => {
  const branch = branchOf(group.id)
  const title = titleOf(group, changes)
  const openPullRequest = openPullRequestOf(branch)
  run(['git', 'fetch', '--quiet', 'origin', baseBranch, ...(openPullRequest ? [branch] : [])])
  run(['git', 'checkout', '--quiet', '--force', '-B', branch, `origin/${openPullRequest ? branch : baseBranch}`])
  if (openPullRequest) mergeBaseBranch(branch, filesOwnedBy(changes, workspaceManifestFiles()))
  applyChanges(changes)
  const changed = isMerging() || run(['git', 'status', '--porcelain']) !== ''
  if (changed) {
    run(['git', 'add', '--all'])
    run(['git', 'commit', '--quiet', '--message', title])
    run(['git', 'push', '--quiet', ...(openPullRequest ? [] : ['--force']), 'origin', branch])
  }
  const body = bodyOf(group, changes)
  if (openPullRequest) run(['gh', 'pr', 'edit', openPullRequest, '--title', title, '--body-file', '-'], { stdin: body })
  else
    run(['gh', 'pr', 'create', '--base', baseBranch, '--head', branch, '--title', title, '--body-file', '-'], {
      stdin: body,
    })
  if (!pushesWithPersonalToken && (changed || !openPullRequest))
    run(['gh', 'workflow', 'run', 'ci.yml', '--ref', branch])
  console.log(`${openPullRequest ? `Updated #${openPullRequest}` : 'Opened a pull request'}: ${title}`)
}

const closeStalePullRequest = (group: Group, openPullRequest: string) => {
  run([
    ...['gh', 'pr', 'close', openPullRequest, '--delete-branch'],
    ...['--comment', `${baseBranch} already pins the latest versions of ${group.title}.`],
  ])
  console.log(`Closed #${openPullRequest}: ${baseBranch} already pins the latest versions of ${group.title}`)
}

type Outcome = { group: Group; changes: Change[]; error?: string }

const lookUpGroups = async (): Promise<Outcome[]> => {
  const imagePins = repositoryImagePins()
  const unfollowed = unfollowedImages([...imagePins.keys()])
  if (unfollowed.length > 0) throw new Error(`No pin follows the image ${unfollowed.join(', ')}: add it to imageRules`)
  const imageLookupOf = memoized(async (repository: string) => {
    const pin = imagePins.get(repository)
    if (!pin) throw new Error(`No file pins ${repository}`)
    return lookUpImage(repository, pin)
  })
  return Promise.all(
    groups.map(async (group) => {
      try {
        const changes = (await group.changesOf({ imagePins, imageLookupOf })).filter(
          (change): change is Change => change !== undefined,
        )
        return { group, changes }
      } catch (error) {
        return { group, changes: [], error: error instanceof Error ? error.message : String(error) }
      }
    }),
  )
}

const summaryOf = ({ group, changes: followed, error }: Outcome) => {
  const changes = pendingOf(followed)
  if (error) return `${group.title}: the lookup failed, so it is left as it is (${error})`
  if (changes.length === 0) return `${group.title} is on its latest versions`
  return [
    `${titleOf(group, changes)}  [${group.id}]`,
    ...changes.map((change) => `  ${change.name} ${change.from} → ${change.to}${isMajor(change) ? ' (major)' : ''}`),
  ].join('\n')
}

const writeLocally = (outcomes: Outcome[], groupId: string) => {
  const outcome = outcomes.find(({ group }) => group.id === groupId)
  if (!outcome) throw new Error(`Unknown group ${groupId}; choose from ${groups.map((group) => group.id).join(', ')}`)
  if (outcome.error) {
    console.error(`Nothing was written for ${outcome.group.title}: its lookup failed`)
    process.exitCode = 1
    return
  }
  const changes = pendingOf(outcome.changes)
  if (changes.length === 0) return
  applyChanges(changes)
  console.log(`Wrote ${changes.length} new pins for ${outcome.group.title}`)
}

const openPullRequests = (outcomes: Outcome[]) => {
  for (const outcome of outcomes) {
    const { group, changes, error } = outcome
    try {
      run(['git', 'checkout', '--quiet', '--force', '--detach', `origin/${baseBranch}`])
      const openPullRequest = error ? undefined : openPullRequestOf(branchOf(group.id))
      const step = stepOf({
        failed: error !== undefined,
        changes,
        hasOpenPullRequest: openPullRequest !== undefined,
        hasWorkflowToken: pushesWithPersonalToken,
      })
      if (step === 'close' && openPullRequest) closeStalePullRequest(group, openPullRequest)
      if (step === 'needs-token')
        console.log(`${group.title}: changes workflow files, which only PIN_BUMPS_TOKEN may push; skipped`)
      if (step === 'open-or-update') openOrUpdatePullRequest(group, changes)
    } catch (failure) {
      console.error(`${group.title}: ${failure instanceof Error ? failure.message : failure}`)
      if (isMerging()) run(['git', 'merge', '--abort'])
      process.exitCode = 1
    }
  }
}

if (import.meta.main) {
  const argumentsGiven = process.argv.slice(2)
  const writeIndex = argumentsGiven.indexOf('--write')
  if (writeIndex !== -1 || argumentsGiven.includes('--pull-requests')) keepBiomeBeforeAnyInstall()
  if (argumentsGiven.includes('--pull-requests')) {
    run(['git', 'fetch', '--quiet', 'origin', baseBranch])
    run(['git', 'checkout', '--quiet', '--force', '--detach', `origin/${baseBranch}`])
  }
  const outcomes = await lookUpGroups()
  for (const outcome of outcomes) console.log(summaryOf(outcome))
  if (outcomes.some((outcome) => outcome.error)) process.exitCode = 1
  if (writeIndex !== -1) writeLocally(outcomes, argumentsGiven[writeIndex + 1] ?? '')
  else if (argumentsGiven.includes('--pull-requests')) openPullRequests(outcomes)
}
