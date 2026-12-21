import type { Billing } from './billing.ts'
import type { OfferName } from './offers.ts'
import type { HostSize } from './plans.ts'
import type { SizeFigures } from './runtime-hours.ts'

export type StripeSettings = Readonly<{
  secretKey: string
  webhookSecret: string
  lookupKeys: Readonly<Record<OfferName, string>>
  runtimeLookupKeys: SizeFigures<string>
  hoursPerSeat: SizeFigures
}>

const settingNames = {
  secretKey: 'SPYRIA_STRIPE_SECRET_KEY',
  webhookSecret: 'SPYRIA_STRIPE_WEBHOOK_SECRET',
  teamMonthly: 'SPYRIA_STRIPE_TEAM_MONTHLY_LOOKUP_KEY',
  teamYearly: 'SPYRIA_STRIPE_TEAM_YEARLY_LOOKUP_KEY',
  runtimeSmall: 'SPYRIA_STRIPE_RUNTIME_SMALL_LOOKUP_KEY',
  runtimeMedium: 'SPYRIA_STRIPE_RUNTIME_MEDIUM_LOOKUP_KEY',
  runtimeLarge: 'SPYRIA_STRIPE_RUNTIME_LARGE_LOOKUP_KEY',
  hoursPerSeatSmall: 'SPYRIA_RUNTIME_HOURS_PER_SEAT_SMALL',
  hoursPerSeatMedium: 'SPYRIA_RUNTIME_HOURS_PER_SEAT_MEDIUM',
  hoursPerSeatLarge: 'SPYRIA_RUNTIME_HOURS_PER_SEAT_LARGE',
} as const

const runtimeLookupKeyNames: SizeFigures<string> = {
  small: settingNames.runtimeSmall,
  medium: settingNames.runtimeMedium,
  large: settingNames.runtimeLarge,
}

const hoursPerSeatNames: SizeFigures<string> = {
  small: settingNames.hoursPerSeatSmall,
  medium: settingNames.hoursPerSeatMedium,
  large: settingNames.hoursPerSeatLarge,
}

type Environment = Readonly<Record<string, string | undefined>>

const settingOf = (environment: Environment, name: string) => (environment[name] ?? '').trim()

const isHourCount = (value: string) => /^\d+(\.\d+)?$/.test(value)

export const missingStripeSettingsOf = (billing: Billing, environment: Environment) =>
  billing === 'stripe' ? Object.values(settingNames).filter((name) => settingOf(environment, name) === '') : []

export const stripeSettingsRefusalOf = (billing: Billing, environment: Environment) => {
  const missing = missingStripeSettingsOf(billing, environment)
  if (missing.length > 0)
    return `SPYRIA_BILLING=stripe needs ${missing.join(', ')}: set ${missing.length > 1 ? 'them' : 'it'}, or turn billing off`
  const notHours = Object.values(hoursPerSeatNames).filter(
    (name) => billing === 'stripe' && !isHourCount(settingOf(environment, name)),
  )
  return notHours.length > 0 ? `${notHours.join(', ')} must be a number of hours from 0, such as 40 or 7.5` : undefined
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
  hoursPerSeat: bySize((size) => Number(settingOf(environment, hoursPerSeatNames[size]))),
})
