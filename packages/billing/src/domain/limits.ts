import { noLimits, type PlanLimits, planLimitsOn } from '@spyria/kernel'
import type { Billing } from './billing.ts'
import type { WorkspacePlanName } from './plans.ts'

export type { PlanLimits }
export { noLimits }

export const planLimitsOf = (billing: Billing, plan: WorkspacePlanName | undefined): PlanLimits =>
  billing === 'stripe' ? planLimitsOn(plan ?? null) : noLimits
