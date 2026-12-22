import type { Billing } from './billing.ts'
import { type OfferName, trialDays } from './offers.ts'
import type { HostSize } from './plans.ts'
import type { SizeFigures } from './runtime-hours.ts'

export type StripeSettings = Readonly<{
  secretKey: string
  webhookSecret: string
  lookupKeys: Readonly<Record<OfferName, string>>
  runtimeLookupKeys: SizeFigures<string>
  includedHours: SizeFigures
  runtimeTrialDays: number
}>

const settingNames = {
  secretKey: 'SPYRIA_STRIPE_SECRET_KEY',
  webhookSecret: 'SPYRIA_STRIPE_WEBHOOK_SECRET',
  teamMonthly: 'SPYRIA_STRIPE_TEAM_MONTHLY_LOOKUP_KEY',
  teamYearly: 'SPYRIA_STRIPE_TEAM_YEARLY_LOOKUP_KEY',
  runtimeSmall: 'SPYRIA_STRIPE_RUNTIME_SMALL_LOOKUP_KEY',
  runtimeMedium: 'SPYRIA_STRIPE_RUNTIME_MEDIUM_LOOKUP_KEY',
  runtimeLarge: 'SPYRIA_STRIPE_RUNTIME_LARGE_LOOKUP_KEY',
  includedHoursSmall: 'SPYRIA_RUNTIME_HOURS_SMALL',
  includedHoursMedium: 'SPYRIA_RUNTIME_HOURS_MEDIUM',
  includedHoursLarge: 'SPYRIA_RUNTIME_HOURS_LARGE',
} as const

const runtimeLookupKeyNames: SizeFigures<string> = {
  small: settingNames.runtimeSmall,
  medium: settingNames.runtimeMedium,
  large: settingNames.runtimeLarge,
}

const includedHoursNames: SizeFigures<string> = {
  small: settingNames.includedHoursSmall,
  medium: settingNames.includedHoursMedium,
  large: settingNames.includedHoursLarge,
}

const runtimeTrialDaysName = 'SPYRIA_RUNTIME_TRIAL_DAYS'

type Environment = Readonly<Record<string, string | undefined>>

const settingOf = (environment: Environment, name: string) => (environment[name] ?? '').trim()

const isHourCount = (value: string) => /^\d+(\.\d+)?$/.test(value)
const isDayCount = (value: string) => value === '' || /^\d+$/.test(value)

export const missingStripeSettingsOf = (billing: Billing, environment: Environment) =>
  billing === 'stripe' ? Object.values(settingNames).filter((name) => settingOf(environment, name) === '') : []

export const stripeSettingsRefusalOf = (billing: Billing, environment: Environment) => {
  const missing = missingStripeSettingsOf(billing, environment)
  if (missing.length > 0)
    return `SPYRIA_BILLING=stripe needs ${missing.join(', ')}: set ${missing.length > 1 ? 'them' : 'it'}, or turn billing off`
  if (billing !== 'stripe') return undefined
  const notHours = Object.values(includedHoursNames).filter((name) => !isHourCount(settingOf(environment, name)))
  if (notHours.length > 0) return `${notHours.join(', ')} must be a number of hours from 0, such as 40 or 7.5`
  return isDayCount(settingOf(environment, runtimeTrialDaysName))
    ? undefined
    : `${runtimeTrialDaysName} must be a whole number of days from 0, such as 7`
}

const bySize = <Value>(figureOf: (size: HostSize) => Value): SizeFigures<Value> => ({
  small: figureOf('small'),
  medium: figureOf('medium'),
  large: figureOf('large'),
})

export const stripeSettingsOf = (environment: Environment): StripeSettings => ({
  secretKey: settingOf(environment, settingNames.secretKey),
  webhookSecret: settingOf(environment, settingNames.webhookSecret),
  lookupKeys: {
    'team-monthly': settingOf(environment, settingNames.teamMonthly),
    'team-yearly': settingOf(environment, settingNames.teamYearly),
  },
  runtimeLookupKeys: bySize((size) => settingOf(environment, runtimeLookupKeyNames[size])),
  includedHours: bySize((size) => Number(settingOf(environment, includedHoursNames[size]))),
  runtimeTrialDays: Number(settingOf(environment, runtimeTrialDaysName) || trialDays),
})
