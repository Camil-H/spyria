import { rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { accessAdvice, fetchFromRepository, type GithubAccess, repository, signedInAccess } from './github.ts'
import { releaseSignerOf } from './release.ts'

export type AssetDownload = (name: string) => Promise<Uint8Array>
export type SignatureCheck = (checksums: Uint8Array, bundle: Uint8Array) => Promise<boolean>

const releaseAssetUrlOf = (version: string, name: string) =>
  `https://github.com/${repository}/releases/download/v${version}/${name}`

export const checksumIn = (checksums: string, name: string) =>
  checksums
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .find(([, file]) => file === name)?.[0]

const sha256Of = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')

const downloadTimeoutMilliseconds = 120_000

const publicDownloadFrom =
  (version: string): AssetDownload =>
  async (name) => {
    const url = releaseAssetUrlOf(version, name)
    const response = await fetch(url, { signal: AbortSignal.timeout(downloadTimeoutMilliseconds) })
    if (!response.ok) throw new Error(`Downloading ${url} failed (${response.status}): ${accessAdvice}`)
    return new Uint8Array(await response.arrayBuffer())
  }

const assetIdsOf = async (version: string, access: GithubAccess) => {
  const response = await fetchFromRepository(`releases/tags/v${version}`, access)
  if (!response.ok) throw new Error(`GitHub did not show the release ${version} (${response.status}): ${accessAdvice}`)
  const { assets } = (await response.json()) as { assets: { id: number; name: string }[] }
  return new Map(assets.map(({ id, name }) => [name, id]))
}

const signedInDownloadFrom = (version: string, access: GithubAccess): AssetDownload => {
  let assetIds: ReturnType<typeof assetIdsOf> | undefined
  return async (name) => {
    assetIds ??= assetIdsOf(version, access)
    const id = (await assetIds).get(name)
    if (id === undefined) throw new Error(`The release ${version} has no ${name}`)
    const response = await fetchFromRepository(`releases/assets/${id}`, access, {
      accept: 'application/octet-stream',
      timeoutMilliseconds: downloadTimeoutMilliseconds,
    })
    if (!response.ok) throw new Error(`Downloading ${name} of the release ${version} failed (${response.status})`)
    return new Uint8Array(await response.arrayBuffer())
  }
}

export const downloadFrom = (version: string, access: GithubAccess = signedInAccess()): AssetDownload =>
  access.token === undefined ? publicDownloadFrom(version) : signedInDownloadFrom(version, access)

export const cosignCheckOf =
  (version: string, cosign = 'cosign'): SignatureCheck =>
  async (checksums, bundle) => {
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
            cosign,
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

type AssetChecks = { download: AssetDownload; verify: SignatureCheck; isSignatureChecked: boolean }

export const isCosignInstalled = () => Bun.which('cosign', { PATH: process.env.PATH ?? '' }) !== null

export const releaseAssetsOf = async (version: string, { download, verify, isSignatureChecked }: AssetChecks) => {
  const checksums = await download('spyria-checksums.txt')
  if (isSignatureChecked && !(await verify(checksums, await download('spyria-checksums.txt.sigstore.json'))))
    throw new Error(`The checksums of Spyria ${version} are not signed by its Publish workflow`)
  const checksumsText = new TextDecoder().decode(checksums)
  return {
    isListed: (name: string) => checksumIn(checksumsText, name) !== undefined,
    verified: async (name: string) => {
      const asset = await download(name)
      if (sha256Of(asset) !== checksumIn(checksumsText, name))
        throw new Error(`The ${name} of Spyria ${version} does not match its checksum`)
      return asset
    },
  }
}

export const verifiedAsset = async (version: string, name: string, checks: AssetChecks) =>
  (await releaseAssetsOf(version, checks)).verified(name)
