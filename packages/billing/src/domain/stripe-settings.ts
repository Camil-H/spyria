import type { Billing } from './billing.ts'
import type { OfferName } from './offers.ts'

export type StripeSettings = Readonly<{
  secretKey: string
  webhookSecret: string
  lookupKeys: Readonly<Record<OfferName, string>>
}>

const settingNames = {
  secretKey: 'SPYRIA_STRIPE_SECRET_KEY',
  webhookSecret: 'SPYRIA_STRIPE_WEBHOOK_SECRET',
  teamMonthly: 'SPYRIA_STRIPE_TEAM_MONTHLY_LOOKUP_KEY',
  teamYearly: 'SPYRIA_STRIPE_TEAM_YEARLY_LOOKUP_KEY',
} as const

type Environment = Readonly<Record<string, string | undefined>>

const settingOf = (environment: Environment, name: string) => (environment[name] ?? '').trim()

export const missingStripeSettingsOf = (billing: Billing, environment: Environment) =>
  billing === 'stripe' ? Object.values(settingNames).filter((name) => settingOf(environment, name) === '') : []

export const stripeSettingsRefusalOf = (billing: Billing, environment: Environment) => {
  const missing = missingStripeSettingsOf(billing, environment)
  return missing.length > 0
    ? `SPYRIA_BILLING=stripe needs ${missing.join(', ')}: set ${missing.length > 1 ? 'them' : 'it'}, or turn billing off`
    : undefined
}

export const stripeSettingsOf = (environment: Environment): StripeSettings => ({
  secretKey: settingOf(environment, settingNames.secretKey),
  webhookSecret: settingOf(environment, settingNames.webhookSecret),
  lookupKeys: {
    'team-monthly': settingOf(environment, settingNames.teamMonthly),
    'team-yearly': settingOf(environment, settingNames.teamYearly),
  },
})
