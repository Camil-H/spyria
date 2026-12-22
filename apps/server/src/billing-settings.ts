import {
  type Billing,
  createStripeBillingProvider,
  createStripeEventVerifier,
  OffersMissing,
  PricesInSeveralCurrencies,
  PricesWithoutUnitAmount,
  RuntimePricesMissing,
  stripeSettingsOf,
  stripeSettingsRefusalOf,
} from '@spyria/billing/server'
import { log } from '@spyria/kernel'

type Environment = Readonly<Record<string, string | undefined>>

const refusingMissingPrices = (check: Promise<unknown>) =>
  check.catch((error: unknown) => {
    if (
      error instanceof OffersMissing ||
      error instanceof RuntimePricesMissing ||
      error instanceof PricesWithoutUnitAmount ||
      error instanceof PricesInSeveralCurrencies
    )
      throw new Error(error.message)
    log.warn({
      event: 'billing.offers_unreachable',
      body: 'Stripe could not be reached to check the Team and runtime hour prices at start: billing reads them again when it needs them',
      error,
    })
  })

export const billingAdaptersOf = async (
  billing: Billing,
  environment: Environment,
  { fetchStripe }: { fetchStripe?: typeof fetch } = {},
) => {
  const refusal = stripeSettingsRefusalOf(billing, environment)
  if (refusal) throw new Error(refusal)
  if (billing !== 'stripe') return {}
  const settings = stripeSettingsOf(environment)
  const billingProvider = createStripeBillingProvider(settings, { fetchStripe })
  await refusingMissingPrices(billingProvider.offersOf())
  await refusingMissingPrices(billingProvider.runtimeOfferOf())
  return { billingProvider, billingEvents: createStripeEventVerifier(settings.webhookSecret) }
}
