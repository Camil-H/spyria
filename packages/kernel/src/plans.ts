export type PlanLimits = Readonly<{
  members: number | null
  externalGuests: boolean
  toolServers: number | null
  customRoles: boolean
  runtimeHosts: boolean
  auditExport: boolean
  auditRetention: boolean
  browserSiteRules: boolean
}>
export type UpgradePlan = 'team' | 'enterprise'

export const noLimits: PlanLimits = {
  members: null,
  externalGuests: true,
  toolServers: null,
  customRoles: true,
  runtimeHosts: true,
  auditExport: true,
  auditRetention: true,
  browserSiteRules: true,
}

const teamLimits: PlanLimits = { ...noLimits, auditExport: false, auditRetention: false, browserSiteRules: false }

const starterLimits: PlanLimits = {
  ...teamLimits,
  members: 5,
  externalGuests: false,
  toolServers: 5,
  customRoles: false,
  runtimeHosts: false,
}

export const planLimitsOn = (plan: string | null): PlanLimits =>
  plan === 'starter' ? starterLimits : plan === 'team' ? teamLimits : noLimits
