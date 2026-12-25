import { DomainError, errorKind } from '@spyria/kernel'

class BillingError extends DomainError {}

export const PlanNotValid = errorKind('plan_not_valid', (reason: string) => reason, BillingError)
export const FreeWorkspaceAlreadyCreated = errorKind(
  'free_workspace_already_created',
  () =>
    'This address already created a workspace on the free plan. Once that workspace is on Team, or has been erased, this address can create another.',
  BillingError,
)
export const OfferNotValid = errorKind(
  'offer_not_valid',
  () => 'Choose the Team plan billed monthly or yearly',
  BillingError,
)
export const SeatCountNotValid = errorKind('seat_count_not_valid', (reason: string) => reason, BillingError)
export const BillingNotOn = errorKind(
  'billing_not_on',
  () => 'This instance does not sell plans: every workspace has every feature',
  BillingError,
)
export const CheckoutNotOffered = errorKind(
  'checkout_not_offered',
  () =>
    'Only a workspace on the free plan can upgrade to Team here. The operator of this instance sets Enterprise plans.',
  BillingError,
)
export const SubscriptionAlreadyLive = errorKind(
  'subscription_already_live',
  () => 'This workspace already has a Team subscription. Manage it from the billing portal.',
  BillingError,
)
export const NoSubscription = errorKind(
  'no_subscription',
  () => 'This workspace has no Team subscription yet. Upgrade to Team first.',
  BillingError,
)
export const NoBillingAccount = errorKind(
  'no_billing_account',
  () => 'This workspace has no billing account yet. Upgrade to Team first.',
  BillingError,
)
export const WebhookSignatureNotValid = errorKind(
  'webhook_signature_not_valid',
  () => 'The billing event signature is not valid',
  BillingError,
)
export const BillingProviderFailed = errorKind(
  'billing_provider_failed',
  () => 'Stripe could not complete this request. Try again in a moment.',
  BillingError,
)
export const OffersMissing = errorKind(
  'offers_missing',
  (lookupKeys: readonly string[]) =>
    `Stripe has no active price with the lookup key ${lookupKeys.join(', ')}: set the lookup key on the Team prices in Stripe, or correct the setting`,
  BillingError,
)
export const RuntimeLimitNotValid = errorKind(
  'runtime_limit_not_valid',
  () =>
    "The limit on extra runtime hours is the default, no limit, or an amount from 0 up to 100,000,000 of the currency's smallest unit",
  BillingError,
)
export const RuntimePricesMissing = errorKind(
  'runtime_prices_missing',
  (lookupKeys: readonly string[]) =>
    `Stripe has no active metered price with a meter for the lookup key ${lookupKeys.join(', ')}: set the lookup key on the runtime hour prices in Stripe, with a meter that sums the seconds, or correct the setting`,
  BillingError,
)
export const PricesWithoutUnitAmount = errorKind(
  'prices_without_unit_amount',
  (lookupKeys: readonly string[]) =>
    `The Stripe price with the lookup key ${lookupKeys.join(', ')} has no amount per unit: give it a per-unit price rather than tiers`,
  BillingError,
)
export const PricesInSeveralCurrencies = errorKind(
  'prices_in_several_currencies',
  (currencies: readonly string[]) =>
    `The Team and runtime hour prices in Stripe are in several currencies (${currencies.join(', ')}): set them all in one currency, since a Stripe customer pays in one`,
  BillingError,
)
export const MeterEventRefused = errorKind(
  'meter_event_refused',
  () => 'Stripe refused this meter event, so it did not count it',
  BillingError,
)
export const RuntimeReportsRefused = errorKind(
  'runtime_reports_refused',
  (refused: number) =>
    `Stripe refused ${refused} runtime usage report${refused === 1 ? '' : 's'}: they are sent again at the next try`,
  BillingError,
)
export const SubscriptionStillLive = errorKind(
  'subscription_still_live',
  () =>
    'This workspace pays for Team through a live subscription: cancel it in Stripe first, then set the plan, so the customer is not billed for a plan they no longer have',
  BillingError,
)
