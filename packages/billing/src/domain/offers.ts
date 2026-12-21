import { OfferNotValid } from './errors.ts'
import type { BillingInterval } from './subscription.ts'

export const offerNames = ['team-monthly', 'team-yearly'] as const
export type OfferName = (typeof offerNames)[number]
export const trialDays = 7

export type Offer = Readonly<{
  name: OfferName
  priceId: string
  interval: BillingInterval
  unitAmount: number
  currency: string
}>

export const offerNameFrom = (value: unknown): OfferName => {
  const name = offerNames.find((known) => known === value)
  if (!name) throw new OfferNotValid()
  return name
}

export const intervalOfOffer = (name: OfferName): BillingInterval => (name === 'team-monthly' ? 'month' : 'year')
