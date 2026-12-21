import type { Billing } from './billing.ts'
import type { WorkspacePlanName } from './plans.ts'

export type PlanLimits = Readonly<{
  members: number | null
  externalGuests: boolean
  toolServers: number | null
  customRoles: boolean
  runtimeHosts: boolean
}>

export const noLimits: PlanLimits = {
  members: null,
  externalGuests: true,
  toolServers: null,
  customRoles: true,
  runtimeHosts: true,
}

const starterLimits: PlanLimits = {
  members: 5,
  externalGuests: false,
  toolServers: 5,
  customRoles: false,
  runtimeHosts: false,
}

export const planLimitsOf = (billing: Billing, plan: WorkspacePlanName | undefined): PlanLimits =>
  billing === 'stripe' && plan === 'starter' ? starterLimits : noLimits
