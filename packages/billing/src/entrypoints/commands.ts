import type { WorkspaceId } from '@spyria/kernel'
import type { BillingView } from '../domain/billing-view.ts'
import type { OfferName } from '../domain/offers.ts'

type Input<Extra = object> = Extra & { workspaceId: WorkspaceId }

export type BillingCommands = {
  readBilling: (input: Input) => Promise<BillingView>
  readSeatNotice: (input: Input) => Promise<{ addsPaidSeat: boolean }>
  startCheckout: (input: Input<{ offer: OfferName }>) => Promise<{ url: string }>
  openBillingPortal: (input: Input) => Promise<{ url: string }>
  buySeats: (input: Input<{ seats: number }>) => Promise<BillingView>
  setSeatsAtRenewal: (input: Input<{ seats: number }>) => Promise<BillingView>
  dismissSeatPurchase: (input: Input<{ purchaseId: string }>) => Promise<BillingView>
}
