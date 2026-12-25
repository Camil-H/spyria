import type { WorkspacePlanTransactor } from '../contracts/workspace-plans.ts'
import { SubscriptionStillLive } from '../domain/errors.ts'
import { workspacePlanFrom } from '../domain/plans.ts'
import { isLiveStatus } from '../domain/subscription.ts'

type Dependencies = { transactor: WorkspacePlanTransactor }

export const setWorkspacePlanByOperator = ({ transactor }: Dependencies, { plan }: { plan: unknown }) =>
  transactor.run(async (plans) => {
    const chosen = workspacePlanFrom(plan)
    const subscriptionStatus = await plans.lockSubscriptionStatus()
    if (isLiveStatus(subscriptionStatus)) throw new SubscriptionStillLive()
    await plans.save(chosen)
    if (subscriptionStatus !== undefined) await plans.detachSubscription()
    return chosen
  })
