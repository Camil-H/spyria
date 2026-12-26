import type { WorkspaceId } from '@spyria/kernel'
import type { DomainClaimView } from '../domain/domain-claim.ts'
import { bodyOf, type GetAsMember, type PostAsMember } from './http-body.ts'

export const domainClaimsPath = '/api/domain-claims'
export const domainClaimVerificationPath = `${domainClaimsPath}/verify`
export const domainClaimReleasePath = `${domainClaimsPath}/release`

type Claims = { claims?: DomainClaimView[] }
type DomainInput = { workspaceId: WorkspaceId; domain: string }

export const createHttpDomainClaimCommands = (postAsMember: PostAsMember, getAsMember: GetAsMember) => {
  const claimsAfter = async (path: string, { workspaceId, domain }: DomainInput) =>
    (await bodyOf<Claims>(await postAsMember(workspaceId, path, JSON.stringify({ domain })))).claims ?? []
  return {
    readDomainClaims: async ({ workspaceId }: { workspaceId: WorkspaceId }) =>
      (await bodyOf<Claims>(await getAsMember(workspaceId, domainClaimsPath))).claims ?? [],
    claimDomain: (input: DomainInput) => claimsAfter(domainClaimsPath, input),
    verifyDomainClaim: (input: DomainInput) => claimsAfter(domainClaimVerificationPath, input),
    releaseDomainClaim: (input: DomainInput) => claimsAfter(domainClaimReleasePath, input),
  }
}
