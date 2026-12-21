import { type WorkspaceId, workspaceId } from '@spyria/kernel'
import type { BillingTransactor } from '../contracts/billing-ledger.ts'
import type { BillingEventVerifier, BillingProvider } from '../contracts/billing-provider.ts'
import { applySubscription } from './apply-subscription.ts'

type Dependencies = {
  verifier: BillingEventVerifier
  provider: BillingProvider
  transactorOf: (workspace: WorkspaceId) => BillingTransactor
}

export const receiveBillingEvent = async (
  { verifier, provider, transactorOf }: Dependencies,
  { body, signature, now }: { body: string; signature: string | undefined; now: Date },
) => {
  const event = await verifier.eventFrom({ body, signature })
  if (!event.subscriptionId) return { outcome: 'ignored' as const, event }
  const subscription = await provider.subscriptionOf(event.subscriptionId)
  if (!subscription.workspaceId) return { outcome: 'unknown_workspace' as const, event }
  return transactorOf(workspaceId(subscription.workspaceId)).run(async (ledger) => {
    const recorded = await ledger.recordEvent(event, now)
    if (recorded !== 'recorded') return { outcome: recorded, event }
    return { outcome: await applySubscription(ledger, provider, subscription, now), event }
  })
}
