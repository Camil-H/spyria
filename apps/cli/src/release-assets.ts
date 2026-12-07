import { rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { releaseSignerOf, repository } from './release.ts'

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

export const downloadFrom =
  (version: string): AssetDownload =>
  async (name) => {
    const url = releaseAssetUrlOf(version, name)
    const response = await fetch(url, { signal: AbortSignal.timeout(120_000) })
    if (!response.ok) throw new Error(`Downloading ${url} failed (${response.status})`)
    return new Uint8Array(await response.arrayBuffer())
  }

export const cosignCheckOf =
  (version: string): SignatureCheck =>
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

export const verifiedAsset = async (
  version: string,
  name: string,
  {
    download,
    verify,
    isSignatureChecked,
  }: { download: AssetDownload; verify: SignatureCheck; isSignatureChecked: boolean },
) => {
  const checksums = await download('spyria-checksums.txt')
  if (isSignatureChecked && !(await verify(checksums, await download('spyria-checksums.txt.sigstore.json'))))
    throw new Error(`The checksums of Spyria ${version} are not signed by its Publish workflow`)
  const asset = await download(name)
  if (sha256Of(asset) !== checksumIn(new TextDecoder().decode(checksums), name))
    throw new Error(`The ${name} of Spyria ${version} does not match its checksum`)
  return asset
}
