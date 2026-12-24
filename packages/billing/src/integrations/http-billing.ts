import { refusalOf, type WorkspaceId } from '@spyria/kernel'
import type { BillingView } from '../domain/billing-view.ts'
import type { OfferName } from '../domain/offers.ts'
import type { RuntimeLimit } from '../domain/runtime-hours.ts'

export const billingPath = '/api/billing'
export const billingCheckoutPath = `${billingPath}/checkout`
export const billingPortalPath = `${billingPath}/portal`
export const billingSeatsPath = `${billingPath}/seats`
export const billingRenewalSeatsPath = `${billingPath}/renewal-seats`
export const billingSeatPurchaseDismissalPath = `${billingPath}/seat-purchases/dismiss`
export const billingSeatNoticePath = `${billingPath}/seat-notice`
export const billingRuntimeLimitPath = `${billingPath}/runtime-limit`
export const billingWebhookPath = `${billingPath}/webhook`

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
  addSeats: async ({ workspaceId, seats }: { workspaceId: WorkspaceId; seats: number }) =>
    bodyOf<BillingView>(await postAsMember(workspaceId, billingSeatsPath, JSON.stringify({ seats }))),
  setSeatsAtRenewal: async ({ workspaceId, seats }: { workspaceId: WorkspaceId; seats: number }) =>
    bodyOf<BillingView>(await postAsMember(workspaceId, billingRenewalSeatsPath, JSON.stringify({ seats }))),
  setRuntimeLimit: async ({ workspaceId, limit }: { workspaceId: WorkspaceId; limit: RuntimeLimit }) =>
    bodyOf<BillingView>(await postAsMember(workspaceId, billingRuntimeLimitPath, JSON.stringify({ limit }))),
  dismissSeatPurchase: async ({ workspaceId, purchaseId }: { workspaceId: WorkspaceId; purchaseId: string }) =>
    bodyOf<BillingView>(
      await postAsMember(workspaceId, billingSeatPurchaseDismissalPath, JSON.stringify({ purchaseId })),
    ),
})
