import { type MemberId, requireWorkspacePermission } from '@spyria/kernel'
import type { BillingTransactor } from '../contracts/billing-ledger.ts'
import { NoSubscription } from '../domain/errors.ts'
import { isLiveTeam } from '../domain/plan-billing.ts'
import { runtimeLimitFrom } from '../domain/runtime-hours.ts'

export const setRuntimeLimit = (
  { transactor }: { transactor: BillingTransactor },
  { memberId, limit }: { memberId: MemberId; limit: unknown },
) =>
  transactor.run(async (ledger) => {
    await requireWorkspacePermission(ledger, memberId, 'billing.manage')
    const runtimeLimit = runtimeLimitFrom(limit)
    const plan = await ledger.lockPlan()
    if (!isLiveTeam(plan)) throw new NoSubscription()
    await ledger.savePlan({ ...plan, runtimeLimit })
  })
