import { isExternalGuestRole, type SignedInThrough, type WorkspaceId } from '@spyria/kernel'
import {
  AccountSignInRequired,
  ClaimedDomainCannotCreate,
  ClaimWouldLockYouOut,
  DomainClaimedElsewhere,
  EmailCodeCannotCreate,
  ExternalGuestsNeedAccountSignIn,
  ExternalGuestsNeedClaimedDomain,
  InsiderAsExternalGuest,
  InvalidDomain,
  OutsideClaimedDomains,
} from './errors.ts'

export type DomainClaimView = { domain: string; record: string; isVerified: boolean }
export type DomainClaimsOf = {
  claimingWorkspaceId?: WorkspaceId
  workspaceDomains: readonly string[]
  enforcesSso: boolean
}

const labelPattern = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/
const maximumDomainLength = 253
const verificationPrefix = 'spyria-verify='

export const domainOfEmail = (email: string) => email.trim().toLowerCase().split('@')[1] ?? ''

export const ClaimableDomain = (text: string) => {
  const domain = text.trim().toLowerCase().replace(/^@/, '').replace(/\.$/, '')
  const labels = domain.split('.')
  if (domain.length > maximumDomainLength || labels.length < 2 || !labels.every((label) => labelPattern.test(label)))
    throw new InvalidDomain(text)
  return domain
}

export const verificationRecordOf = (token: string) => `${verificationPrefix}${token}`

export const hasVerificationRecord = (records: readonly (readonly string[])[], token: string) =>
  records.some((chunks) => chunks.join('').trim() === verificationRecordOf(token))

export const requireOwnAddressInside = (email: string, claimedDomains: readonly string[]) => {
  if (claimedDomains.length > 0 && !claimedDomains.includes(domainOfEmail(email)))
    throw new ClaimWouldLockYouOut(domainOfEmail(email))
}

export const requireInvitable = (
  workspaceId: WorkspaceId,
  { email, role }: { email: string; role: string },
  { claimingWorkspaceId, workspaceDomains, enforcesSso }: DomainClaimsOf,
  externalGuestsCanSignIn = true,
) => {
  const domain = domainOfEmail(email)
  if (claimingWorkspaceId !== undefined && claimingWorkspaceId !== workspaceId) throw new DomainClaimedElsewhere(domain)
  if (!isExternalGuestRole(role)) {
    if (workspaceDomains.length > 0 && !workspaceDomains.includes(domain)) throw new OutsideClaimedDomains(email)
    return
  }
  if (workspaceDomains.includes(domain)) throw new InsiderAsExternalGuest(domain)
  if (enforcesSso && workspaceDomains.length === 0) throw new ExternalGuestsNeedClaimedDomain()
  if (enforcesSso && !externalGuestsCanSignIn) throw new ExternalGuestsNeedAccountSignIn()
}

export const requireWorkspaceCreation = (signedInThrough: SignedInThrough) => {
  if (signedInThrough === 'workspace sso') throw new AccountSignInRequired()
  if (signedInThrough === 'claimed domain') throw new ClaimedDomainCannotCreate()
  if (signedInThrough === 'email code') throw new EmailCodeCannotCreate()
}
