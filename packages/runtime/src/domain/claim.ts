import { CodeAlreadyUsed, CodeExpired } from './errors.ts'
import { type RuntimeHost, removalRefusalOf } from './runtime-host.ts'

export const claimCodeAlphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
export const claimLifetimeMilliseconds = 15 * 60_000
export const installHostClaimLifetimeMilliseconds = 24 * 60 * 60_000
const claimCodeLength = 8
const unbiasedByteLimit = 256 - (256 % claimCodeAlphabet.length)

export const newClaimCode = () => {
  let code = ''
  while (code.length < claimCodeLength)
    for (const byte of crypto.getRandomValues(new Uint8Array(claimCodeLength * 2)))
      if (byte < unbiasedByteLimit && code.length < claimCodeLength)
        code += claimCodeAlphabet[byte % claimCodeAlphabet.length]
  return code
}

export const newSecretToken = () =>
  crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: 'base64url', omitPadding: true })

export const hashSecret = async (secret: string) =>
  new Uint8Array(await crypto.subtle.digest('SHA-512', new TextEncoder().encode(secret))).toHex()

export const isClaimExpired = (claimExpiresAt: number, now: number) => now >= claimExpiresAt

export const claimRefusal = (
  claim: Pick<RuntimeHost, 'removedAt' | 'deleteRuntimesOnRemoval' | 'claimExpiresAt'> & { claimed: boolean },
  now: number,
) => {
  if (claim.removedAt !== null) return removalRefusalOf(claim)
  if (claim.claimed) return new CodeAlreadyUsed()
  if (claim.claimExpiresAt === null || isClaimExpired(claim.claimExpiresAt, now)) return new CodeExpired()
  return undefined
}

const derivedClaimCodeLength = 16

export const claimCodeFromBytes = (bytes: Uint8Array) =>
  [...bytes.subarray(0, derivedClaimCodeLength)]
    .map((byte) => claimCodeAlphabet[byte % claimCodeAlphabet.length])
    .join('')

export const claimUrlOf = (origin: string, code: string) => `${origin}/h/${code}`
