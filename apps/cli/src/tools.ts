import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { inflateRawSync } from 'node:zlib'

export type ToolPlatform = 'linux_amd64' | 'linux_arm64' | 'darwin_amd64' | 'darwin_arm64'
export type ToolName = 'tofu' | 'cosign'

export type PinnedTool = {
  version: string
  urlOf: (platform: ToolPlatform) => string
  sha256: Record<ToolPlatform, string>
  binaryIn: (download: Uint8Array) => Uint8Array
  versionCommand: string[]
  versionIn: (output: string) => string | undefined
}

export const fileInZip = (zip: Buffer, wanted: string) => {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  let entry = zip.readUInt32LE(end + 16)
  for (let index = 0; index < zip.readUInt16LE(end + 10); index++) {
    const nameLength = zip.readUInt16LE(entry + 28)
    const name = zip.subarray(entry + 46, entry + 46 + nameLength).toString()
    if (name === wanted) {
      const local = zip.readUInt32LE(entry + 42)
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
      const data = zip.subarray(start, start + zip.readUInt32LE(entry + 20))
      return zip.readUInt16LE(entry + 10) === 8 ? inflateRawSync(data) : data
    }
    entry += 46 + nameLength + zip.readUInt16LE(entry + 30) + zip.readUInt16LE(entry + 32)
  }
  throw new Error(`${wanted} is not in the archive`)
}

const jsonField = (output: string, field: string) => {
  try {
    const value = (JSON.parse(output) as Record<string, unknown>)[field]
    return typeof value === 'string' ? value.replace(/^v/, '') : undefined
  } catch {
    return undefined
  }
}

const tofuVersion = '1.10.6'
const cosignVersion = '2.6.1'

export const pinnedTools: Record<ToolName, PinnedTool> = {
  tofu: {
    version: tofuVersion,
    urlOf: (platform) =>
      `https://github.com/opentofu/opentofu/releases/download/v${tofuVersion}/tofu_${tofuVersion}_${platform}.zip`,
    sha256: {
      linux_amd64: '15b7bed76420b50da3e121769c43341df8cd57d751ca14e6dbe9c850124c6dac',
      linux_arm64: 'a32f653d686a8cad9b9be82101eb5b5e834fbfa8d095842fa1820c5d27fad967',
      darwin_amd64: '85115c8ec23b48b425259060347ff932355dad48056fa83ade05f7d890dc43ed',
      darwin_arm64: '6da8ee57f20113c302baeddc1f0c6340589fa1f7af04d41282e406cfa53c0b59',
    },
    binaryIn: (download) => fileInZip(Buffer.from(download), 'tofu'),
    versionCommand: ['version', '-json'],
    versionIn: (output) => jsonField(output, 'terraform_version'),
  },
  cosign: {
    version: cosignVersion,
    urlOf: (platform) =>
      `https://github.com/sigstore/cosign/releases/download/v${cosignVersion}/cosign-${platform.replace('_', '-')}`,
    sha256: {
      linux_amd64: '064954c5d8c7e3b28188eee5b1727b31c411550bc5fefd41aa672d3c761d103a',
      linux_arm64: '56a16480bdd56ec789abaa65924402f6b92c0041f06885995853c05567b76f34',
      darwin_amd64: 'f1ed2787cc9648fd3c644fcb279e43f3f55da63b788d69a527aa14ad97ffdca1',
      darwin_arm64: '54047052cf46f40a5c3c95a510db276e164ba77e096aea1ca1b733f770359689',
    },
    binaryIn: (download) => download,
    versionCommand: ['version', '--json'],
    versionIn: (output) => jsonField(output, 'gitVersion'),
  },
}

export const toolPlatformOf = (platform: string, architecture: string): ToolPlatform => {
  const system = { linux: 'linux', darwin: 'darwin' }[platform]
  const processor = { x64: 'amd64', arm64: 'arm64' }[architecture]
  if (!system || !processor) throw new Error(`OpenTofu and cosign are not fetched for ${platform} on ${architecture}`)
  return `${system}_${processor}` as ToolPlatform
}

export type ToolSources = {
  pins?: Record<ToolName, PinnedTool>
  folder?: string
  platform?: ToolPlatform
  download?: (url: string) => Promise<Uint8Array>
  installedVersionOf?: (name: ToolName, versionCommand: string[]) => string | undefined
}

const downloadOf = async (url: string) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(300_000) })
  if (!response.ok) throw new Error(`Downloading ${url} failed (${response.status})`)
  return new Uint8Array(await response.arrayBuffer())
}

const installedVersionOn = (name: ToolName, versionCommand: string[]) => {
  if (Bun.which(name) === null) return undefined
  const result = Bun.spawnSync([name, ...versionCommand], { stdout: 'pipe', stderr: 'ignore' })
  return result.exitCode === 0 ? result.stdout.toString() : undefined
}

export const toolsFolder = join(homedir(), '.spyria', 'tools')
const sha256Of = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')

export const toolPathOf = async (
  name: ToolName,
  {
    pins = pinnedTools,
    folder = toolsFolder,
    platform = toolPlatformOf(process.platform, process.arch),
    download = downloadOf,
    installedVersionOf = installedVersionOn,
  }: ToolSources = {},
) => {
  const tool = pins[name]
  const installed = installedVersionOf(name, tool.versionCommand)
  if (installed !== undefined && tool.versionIn(installed) === tool.version) return name
  const path = join(folder, `${name}-${tool.version}`, name)
  if (existsSync(path)) return path
  const url = tool.urlOf(platform)
  const downloaded = await download(url)
  if (sha256Of(downloaded) !== tool.sha256[platform])
    throw new Error(`${url} does not match the checksum this release of spyria pins for it`)
  mkdirSync(join(folder, `${name}-${tool.version}`), { recursive: true, mode: 0o700 })
  const partial = `${path}.${crypto.randomUUID()}.partial`
  writeFileSync(partial, tool.binaryIn(downloaded))
  chmodSync(partial, 0o755)
  renameSync(partial, path)
  return path
}
