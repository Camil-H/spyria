import { chmodSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { releaseSignerOf, repository } from './release.ts'

const releaseAssetUrlOf = (version: string, name: string) =>
  `https://github.com/${repository}/releases/download/v${version}/${name}`

export const binaryNameOf = (platform: string, architecture: string) =>
  `spyria-${platform}-${architecture === 'arm64' ? 'arm64' : 'x64'}`

export const checksumIn = (checksums: string, name: string) =>
  checksums
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .find(([, file]) => file === name)?.[0]

const sha256Of = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')

const downloaded = async (url: string) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) })
  if (!response.ok) throw new Error(`Downloading ${url} failed (${response.status})`)
  return new Uint8Array(await response.arrayBuffer())
}

const verifiesSignature = (version: string) => async (checksums: Uint8Array, bundle: Uint8Array) => {
  const signer = releaseSignerOf(version)
  const work = join(tmpdir(), `spyria-${crypto.randomUUID()}`)
  const checksumsPath = `${work}-checksums.txt`
  const bundlePath = `${work}-checksums.sigstore.json`
  writeFileSync(checksumsPath, checksums)
  writeFileSync(bundlePath, bundle)
  try {
    return (
      Bun.spawnSync(
        [
          'cosign',
          'verify-blob',
          checksumsPath,
          '--bundle',
          bundlePath,
          '--certificate-identity-regexp',
          signer.identity,
          '--certificate-oidc-issuer',
          signer.issuer,
        ],
        { stdout: 'ignore', stderr: 'ignore' },
      ).exitCode === 0
    )
  } finally {
    rmSync(checksumsPath, { force: true })
    rmSync(bundlePath, { force: true })
  }
}

export const replaceOwnBinary = async (
  version: string,
  {
    executable = process.execPath,
    download = (name: string) => downloaded(releaseAssetUrlOf(version, name)),
    hasCosign = () => Bun.which('cosign', { PATH: process.env.PATH ?? '' }) !== null,
    verify = verifiesSignature(version),
    warn = (message: string) => console.log(message),
  }: {
    executable?: string
    download?: (name: string) => Promise<Uint8Array>
    hasCosign?: () => boolean
    verify?: (checksums: Uint8Array, bundle: Uint8Array) => Promise<boolean>
    warn?: (message: string) => void
  } = {},
) => {
  const name = binaryNameOf(process.platform, process.arch)
  const checksums = await download('spyria-checksums.txt')
  const isSignatureChecked = hasCosign()
  if (!isSignatureChecked)
    warn(
      `cosign is missing, so the signature of the spyria tool of ${version} is not checked, only its checksum: install cosign to have it checked`,
    )
  if (isSignatureChecked && !(await verify(checksums, await download('spyria-checksums.txt.sigstore.json'))))
    throw new Error(
      `The checksums of Spyria ${version} are not signed by its Publish workflow: the spyria tool is kept`,
    )
  const binary = await download(name)
  if (sha256Of(binary) !== checksumIn(new TextDecoder().decode(checksums), name))
    throw new Error(`The ${name} of Spyria ${version} does not match its checksum: the spyria tool is kept`)
  const replacement = `${executable}.new`
  writeFileSync(replacement, binary, { mode: 0o755 })
  chmodSync(replacement, 0o755)
  renameSync(replacement, executable)
}
