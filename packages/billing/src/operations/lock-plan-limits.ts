import { noLimits } from '@spyria/kernel'
import type { WorkspacePlanTransactor } from '../contracts/workspace-plans.ts'
import type { Billing } from '../domain/billing.ts'
import { planLimitsOf } from '../domain/limits.ts'

type Dependencies = { transactor: WorkspacePlanTransactor }

export const lockPlanLimits = ({ transactor }: Dependencies, { billing }: { billing: Billing }) =>
  billing === 'off'
    ? Promise.resolve(noLimits)
    : transactor.run(async (plans) => planLimitsOf(billing, await plans.lockPlanName()))
