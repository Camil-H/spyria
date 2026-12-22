import { type BrowserSettings, isExternalGuestRole } from '@spyria/kernel'
import {
  BrowserSiteRulesNotOnPlan,
  CustomRolesNotOnPlan,
  ExternalGuestsNotOnPlan,
  GuestJoinNotOnPlan,
  JoinOverMemberLimit,
  MemberLimitReached,
} from './errors.ts'

export type WorkspaceLimits = Readonly<{
  members: number | null
  externalGuests: boolean
  customRoles: boolean
  browserSiteRules: boolean
}>
type SeatCount = () => Promise<number>

const reachedLimitOf = async ({ members }: WorkspaceLimits, countTaken: SeatCount) =>
  members !== null && (await countTaken()) >= members ? members : undefined

export const requireRoomToInvite = async (limits: WorkspaceLimits, role: string, countTaken: SeatCount) => {
  if (isExternalGuestRole(role)) {
    if (!limits.externalGuests) throw new ExternalGuestsNotOnPlan()
    return
  }
  const reachedLimit = await reachedLimitOf(limits, countTaken)
  if (reachedLimit !== undefined) throw new MemberLimitReached(reachedLimit)
}

export const joinRefusalOf = async (
  limits: WorkspaceLimits,
  { role, workspaceName }: { role: string; workspaceName: string },
  countMembers: SeatCount,
) => {
  if (isExternalGuestRole(role)) return limits.externalGuests ? undefined : new GuestJoinNotOnPlan(workspaceName)
  const reachedLimit = await reachedLimitOf(limits, countMembers)
  return reachedLimit === undefined ? undefined : new JoinOverMemberLimit(workspaceName, reachedLimit)
}

export const requireCustomRolesOnPlan = (limits: WorkspaceLimits) => {
  if (!limits.customRoles) throw new CustomRolesNotOnPlan()
}

export const requireGuestsOnPlan = (limits: WorkspaceLimits) => {
  if (!limits.externalGuests) throw new ExternalGuestsNotOnPlan()
}

const browserSiteLists = ['allowedInternalAddresses', 'allowedSites', 'blockedSites'] as const

export const requireBrowserSiteRulesOnPlan = (
  limits: WorkspaceLimits,
  stored: BrowserSettings,
  changed: BrowserSettings,
) => {
  if (limits.browserSiteRules) return
  const addsAnAddress = browserSiteLists.some((list) =>
    changed[list].some((address) => !stored[list].includes(address)),
  )
  if (addsAnAddress) throw new BrowserSiteRulesNotOnPlan()
}
