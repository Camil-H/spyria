import { chmodSync, renameSync, writeFileSync } from 'node:fs'
import {
  type AssetDownload,
  cosignCheckOf,
  downloadFrom,
  type SignatureCheck,
  verifiedAsset,
} from './release-assets.ts'

export const binaryNameOf = (platform: string, architecture: string) =>
  `spyria-${platform}-${architecture === 'arm64' ? 'arm64' : 'x64'}`

export const replaceOwnBinary = async (
  version: string,
  {
    executable = process.execPath,
    download = downloadFrom(version),
    hasCosign = () => Bun.which('cosign', { PATH: process.env.PATH ?? '' }) !== null,
    verify = cosignCheckOf(version),
    warn = (message: string) => console.log(message),
  }: {
    executable?: string
    download?: AssetDownload
    hasCosign?: () => boolean
    verify?: SignatureCheck
    warn?: (message: string) => void
  } = {},
) => {
  const name = binaryNameOf(process.platform, process.arch)
  const isSignatureChecked = hasCosign()
  if (!isSignatureChecked)
    warn(
      `cosign is missing, so the signature of the spyria tool of ${version} is not checked, only its checksum: install cosign to have it checked`,
    )
  const binary = await verifiedAsset(version, name, { download, verify, isSignatureChecked }).catch((error: Error) => {
    throw new Error(`${error.message}: the spyria tool is kept`)
  })
  const replacement = `${executable}.new`
  writeFileSync(replacement, binary, { mode: 0o755 })
  chmodSync(replacement, 0o755)
  renameSync(replacement, executable)
}
