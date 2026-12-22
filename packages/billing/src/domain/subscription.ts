export const subscriptionStatuses = ['trialing', 'active', 'past_due', 'canceled'] as const
export type SubscriptionStatus = (typeof subscriptionStatuses)[number]
export const billingIntervals = ['month', 'year'] as const
export type BillingInterval = (typeof billingIntervals)[number]

export type ProviderInvoice = Readonly<{
  id: string
  status: 'draft' | 'open' | 'paid' | 'uncollectible' | 'void'
  amountDue: number
  currency: string
  attemptCount: number
}>

export type ProviderSubscription = Readonly<{
  id: string
  customerId: string
  workspaceId: string | null
  providerStatus: string
  interval: BillingInterval
  seats: number
  trialEndsAt: Date | null
  currentPeriodStart: Date
  currentPeriodEnd: Date
  latestInvoice: ProviderInvoice | null
  trialAddress: string | null
  isUsageOnly: boolean
}>

export type SubscriptionState = Readonly<{
  plan: 'team' | 'starter'
  status: SubscriptionStatus
  interval: BillingInterval
  subscriptionId: string
  trialEndsAt: Date | null
  currentPeriodStart: Date
  currentPeriodEnd: Date
  seats: number
}>

const statusByProviderStatus: Readonly<Record<string, SubscriptionStatus>> = {
  trialing: 'trialing',
  active: 'active',
  past_due: 'past_due',
  unpaid: 'past_due',
  canceled: 'canceled',
  incomplete_expired: 'canceled',
  paused: 'canceled',
}

export const isAwaitingFirstPayment = (subscription: Pick<ProviderSubscription, 'providerStatus'>) =>
  subscription.providerStatus === 'incomplete'

export const subscriptionStatusOf = (providerStatus: string): SubscriptionStatus =>
  statusByProviderStatus[providerStatus] ?? 'past_due'

export const isLiveStatus = (status: SubscriptionStatus | null | undefined) =>
  status === 'trialing' || status === 'active' || status === 'past_due'

export const subscriptionStateOf = (subscription: ProviderSubscription): SubscriptionState => {
  const status = subscriptionStatusOf(subscription.providerStatus)
  return {
    plan: status === 'canceled' ? 'starter' : 'team',
    status,
    interval: subscription.interval,
    subscriptionId: subscription.id,
    trialEndsAt: status === 'trialing' ? subscription.trialEndsAt : null,
    currentPeriodStart: subscription.currentPeriodStart,
    currentPeriodEnd: subscription.currentPeriodEnd,
    seats: subscription.seats,
  }
}

export const hasFailedPayment = ({ latestInvoice }: ProviderSubscription) =>
  latestInvoice !== null && latestInvoice.status === 'open' && latestInvoice.attemptCount > 0

export const hasSettledLastInvoice = ({ latestInvoice }: Pick<ProviderSubscription, 'latestInvoice'>) =>
  latestInvoice === null || latestInvoice.status === 'paid' || latestInvoice.status === 'void'

export const hasUnpaidFailedInvoice = ({ latestInvoice }: Pick<ProviderSubscription, 'latestInvoice'>) =>
  latestInvoice !== null &&
  latestInvoice.attemptCount > 0 &&
  (latestInvoice.status === 'open' || latestInvoice.status === 'uncollectible')
