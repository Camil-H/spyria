import type { BillingTransactor } from '../contracts/billing-ledger.ts'
import type { BillingProvider } from '../contracts/billing-provider.ts'
import { isLiveTeam } from '../domain/plan-billing.ts'

export const keepRuntimeOffer = ({
  transactor,
  provider,
}: {
  transactor: BillingTransactor
  provider: BillingProvider
}) =>
  transactor.run(async (ledger) => {
    const plan = await ledger.lockPlan()
    if (isLiveTeam(plan)) await ledger.savePlan({ ...plan, runtimeOffer: await provider.runtimeOfferOf() })
  })
