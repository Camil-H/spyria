import { expect, test } from 'bun:test'
import { stripeSettingsOf, stripeSettingsRefusalOf } from './stripe-settings.ts'

const complete = {
  SPYRIA_STRIPE_SECRET_KEY: 'sk_test',
  SPYRIA_STRIPE_WEBHOOK_SECRET: 'whsec_test',
  SPYRIA_STRIPE_TEAM_MONTHLY_LOOKUP_KEY: 'spyria-team-monthly',
  SPYRIA_STRIPE_TEAM_YEARLY_LOOKUP_KEY: 'spyria-team-yearly',
  SPYRIA_STRIPE_RUNTIME_SMALL_LOOKUP_KEY: 'spyria-runtime-small',
  SPYRIA_STRIPE_RUNTIME_MEDIUM_LOOKUP_KEY: 'spyria-runtime-medium',
  SPYRIA_STRIPE_RUNTIME_LARGE_LOOKUP_KEY: 'spyria-runtime-large',
  SPYRIA_RUNTIME_HOURS_PER_SEAT_SMALL: '40',
  SPYRIA_RUNTIME_HOURS_PER_SEAT_MEDIUM: '7.5',
  SPYRIA_RUNTIME_HOURS_PER_SEAT_LARGE: '0',
}

test('billing with stripe reads the runtime hour prices and the hours each seat includes of each size', () => {
  expect(stripeSettingsRefusalOf('stripe', complete)).toBeUndefined()
  expect(stripeSettingsOf(complete)).toMatchObject({
    runtimeLookupKeys: {
      small: 'spyria-runtime-small',
      medium: 'spyria-runtime-medium',
      large: 'spyria-runtime-large',
    },
    hoursPerSeat: { small: 40, medium: 7.5, large: 0 },
  })
})

test('billing with stripe names the runtime settings it misses, or the hours per seat that are not a number of hours', () => {
  const { SPYRIA_STRIPE_RUNTIME_LARGE_LOOKUP_KEY, SPYRIA_RUNTIME_HOURS_PER_SEAT_SMALL, ...missing } = complete
  expect(stripeSettingsRefusalOf('stripe', missing)).toBe(
    'SPYRIA_BILLING=stripe needs SPYRIA_STRIPE_RUNTIME_LARGE_LOOKUP_KEY, SPYRIA_RUNTIME_HOURS_PER_SEAT_SMALL: set them, or turn billing off',
  )
  expect(
    stripeSettingsRefusalOf('stripe', {
      ...complete,
      SPYRIA_RUNTIME_HOURS_PER_SEAT_MEDIUM: '-1',
      SPYRIA_RUNTIME_HOURS_PER_SEAT_LARGE: 'lots',
    }),
  ).toBe(
    'SPYRIA_RUNTIME_HOURS_PER_SEAT_MEDIUM, SPYRIA_RUNTIME_HOURS_PER_SEAT_LARGE must be a number of hours from 0, such as 40 or 7.5',
  )
  expect(stripeSettingsRefusalOf('off', {})).toBeUndefined()
})
