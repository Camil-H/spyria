import { type MemberId, requireWorkspacePermission } from '@spyria/kernel'
import type { BillingTransactor } from '../contracts/billing-ledger.ts'
import type { BillingProvider } from '../contracts/billing-provider.ts'
import type { Billing } from '../domain/billing.ts'
import {
  BillingNotOn,
  CheckoutNotOffered,
  NoBillingAccount,
  OfferNotValid,
  SubscriptionAlreadyLive,
} from '../domain/errors.ts'
import { offerNameFrom, trialDays } from '../domain/offers.ts'
import { hasLiveSubscription } from '../domain/plan-billing.ts'

type Dependencies = { transactor: BillingTransactor; provider: BillingProvider }
type Input = { billing: Billing; memberId: MemberId; offer: unknown; returnUrl: string }

export const startCheckout = ({ transactor, provider }: Dependencies, { billing, memberId, offer, returnUrl }: Input) =>
  transactor.run(async (ledger) => {
    await requireWorkspacePermission(ledger, memberId, 'billing.manage')
    if (billing === 'off') throw new BillingNotOn()
    const offerName = offerNameFrom(offer)
    const plan = await ledger.lockPlan()
    if (!plan || plan.plan === 'enterprise') throw new CheckoutNotOffered()
    if (hasLiveSubscription(plan)) throw new SubscriptionAlreadyLive()
    const chosen = (await provider.offersOf()).find((known) => known.name === offerName)
    if (!chosen) throw new OfferNotValid()
    const contact = await ledger.memberContact(memberId)
    const address = contact.email.toLowerCase()
    const workspace = await ledger.workspace()
    const customerId =
      (await ledger.customerId()) ??
      (await provider.createCustomer({
        workspaceId: workspace.id,
        name: workspace.name,
        email: contact.email,
      }))
    await ledger.saveCustomer(customerId)
    const isTrialOffered = !(await ledger.hasTrialClaim(address))
    return {
      url: await provider.checkoutUrl({
        workspaceId: workspace.id,
        customerId,
        offer: chosen,
        seats: Math.max(await ledger.countSeatsInUse(), 1),
        trialDays: isTrialOffered ? trialDays : null,
        trialAddress: isTrialOffered ? address : null,
        returnUrl,
      }),
    }
  })

export const openBillingPortal = (
  { transactor, provider }: Dependencies,
  { memberId, returnUrl }: { memberId: MemberId; returnUrl: string },
) =>
  transactor.run(async (ledger) => {
    await requireWorkspacePermission(ledger, memberId, 'billing.manage')
    const customerId = await ledger.customerId()
    if (!customerId) throw new NoBillingAccount()
    return { url: await provider.portalUrl({ customerId, returnUrl }) }
  })
