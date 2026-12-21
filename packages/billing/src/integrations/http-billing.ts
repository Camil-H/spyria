import { refusalOf, type WorkspaceId } from '@spyria/kernel'
import type { Offer, OfferName } from '../domain/offers.ts'
import type { WorkspacePlanName } from '../domain/plans.ts'
import type { BillingInterval, SubscriptionStatus } from '../domain/subscription.ts'

export const billingPath = '/api/billing'
export const billingCheckoutPath = `${billingPath}/checkout`
export const billingPortalPath = `${billingPath}/portal`
export const billingSeatsPath = `${billingPath}/seats`
export const billingRenewalSeatsPath = `${billingPath}/renewal-seats`
export const billingSeatPurchaseDismissalPath = `${billingPath}/seat-purchases/dismiss`
export const billingSeatNoticePath = `${billingPath}/seat-notice`
export const billingWebhookPath = `${billingPath}/webhook`

export type SeatPurchaseNoticeView = Readonly<{
  id: string
  memberName: string | null
  seats: number
  purchasedAt: string
}>

export type PlanBillingView = Readonly<{
  plan: WorkspacePlanName
  status: SubscriptionStatus | null
  interval: BillingInterval | null
  seatsInUse: number
  seatsPaid: number
  seatsAtRenewal: number | null
  trialEndsAt: string | null
  currentPeriodEnd: string | null
  graceEndsAt: string | null
  hasBillingAccount: boolean
  purchases: readonly SeatPurchaseNoticeView[]
  offers: readonly Offer[]
}>

export type BillingView = Readonly<{ billing: 'off' | 'stripe'; plan: PlanBillingView | null }>

type PostAsMember = (workspaceId: WorkspaceId, path: string, body?: string) => Promise<Response>
type GetAsMember = (workspaceId: WorkspaceId, path: string) => Promise<Response>

const bodyOf = async <Body>(response: Response) => {
  const body = (await response.json().catch(() => ({}))) as Body & { error?: string; message?: string }
  if (!response.ok) throw refusalOf(response.status, body)
  return body as Body
}

export const createHttpBillingCommands = (postAsMember: PostAsMember, getAsMember: GetAsMember) => ({
  readBilling: async ({ workspaceId }: { workspaceId: WorkspaceId }) =>
    bodyOf<BillingView>(await getAsMember(workspaceId, billingPath)),
  readSeatNotice: async ({ workspaceId }: { workspaceId: WorkspaceId }) =>
    bodyOf<{ addsPaidSeat: boolean }>(await getAsMember(workspaceId, billingSeatNoticePath)),
  startCheckout: async ({ workspaceId, offer }: { workspaceId: WorkspaceId; offer: OfferName }) =>
    bodyOf<{ url: string }>(await postAsMember(workspaceId, billingCheckoutPath, JSON.stringify({ offer }))),
  openBillingPortal: async ({ workspaceId }: { workspaceId: WorkspaceId }) =>
    bodyOf<{ url: string }>(await postAsMember(workspaceId, billingPortalPath)),
  buySeats: async ({ workspaceId, seats }: { workspaceId: WorkspaceId; seats: number }) =>
    bodyOf<BillingView>(await postAsMember(workspaceId, billingSeatsPath, JSON.stringify({ seats }))),
  setSeatsAtRenewal: async ({ workspaceId, seats }: { workspaceId: WorkspaceId; seats: number }) =>
    bodyOf<BillingView>(await postAsMember(workspaceId, billingRenewalSeatsPath, JSON.stringify({ seats }))),
  dismissSeatPurchase: async ({ workspaceId, purchaseId }: { workspaceId: WorkspaceId; purchaseId: string }) =>
    bodyOf<BillingView>(
      await postAsMember(workspaceId, billingSeatPurchaseDismissalPath, JSON.stringify({ purchaseId })),
    ),
})

export type BillingCommands = ReturnType<typeof createHttpBillingCommands>
