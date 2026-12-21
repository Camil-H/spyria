import {
  type Billing,
  createStripeBillingProvider,
  createStripeEventVerifier,
  OffersMissing,
  stripeSettingsOf,
  stripeSettingsRefusalOf,
} from '@spyria/billing/server'
import { log } from '@spyria/kernel'

type Environment = Readonly<Record<string, string | undefined>>

export const billingAdaptersOf = async (billing: Billing, environment: Environment) => {
  const refusal = stripeSettingsRefusalOf(billing, environment)
  if (refusal) throw new Error(refusal)
  if (billing !== 'stripe') return {}
  const settings = stripeSettingsOf(environment)
  const billingProvider = createStripeBillingProvider(settings)
  await billingProvider.offersOf().catch((error: unknown) => {
    if (error instanceof OffersMissing) throw new Error(error.message)
    log.warn({
      event: 'billing.offers_unreachable',
      body: 'Stripe could not be reached to check the Team prices at start: checkout reads them again when it opens',
      error,
    })
  })
  return { billingProvider, billingEvents: createStripeEventVerifier(settings.webhookSecret) }
}
