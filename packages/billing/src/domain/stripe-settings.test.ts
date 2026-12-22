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
  SPYRIA_RUNTIME_HOURS_SMALL: '40',
  SPYRIA_RUNTIME_HOURS_MEDIUM: '7.5',
  SPYRIA_RUNTIME_HOURS_LARGE: '0',
}

test('billing with stripe reads the runtime hour prices, the hours of each size the plan includes, and 7 trial days unless set', () => {
  expect(stripeSettingsRefusalOf('stripe', complete)).toBeUndefined()
  expect(stripeSettingsOf(complete)).toMatchObject({
    runtimeLookupKeys: {
      small: 'spyria-runtime-small',
      medium: 'spyria-runtime-medium',
      large: 'spyria-runtime-large',
    },
    includedHours: { small: 40, medium: 7.5, large: 0 },
    runtimeTrialDays: 7,
  })
  expect(stripeSettingsOf({ ...complete, SPYRIA_RUNTIME_TRIAL_DAYS: '' }).runtimeTrialDays).toBe(7)
  expect(stripeSettingsRefusalOf('stripe', { ...complete, SPYRIA_RUNTIME_TRIAL_DAYS: '14' })).toBeUndefined()
  expect(stripeSettingsOf({ ...complete, SPYRIA_RUNTIME_TRIAL_DAYS: '14' }).runtimeTrialDays).toBe(14)
  expect(stripeSettingsOf({ ...complete, SPYRIA_RUNTIME_TRIAL_DAYS: '0' }).runtimeTrialDays).toBe(0)
})

test('billing with stripe names the runtime settings it misses, the hours that are not a number of hours, and trial days that are not whole days', () => {
  const { SPYRIA_STRIPE_RUNTIME_LARGE_LOOKUP_KEY, SPYRIA_RUNTIME_HOURS_SMALL, ...missing } = complete
  expect(stripeSettingsRefusalOf('stripe', missing)).toBe(
    'SPYRIA_BILLING=stripe needs SPYRIA_STRIPE_RUNTIME_LARGE_LOOKUP_KEY, SPYRIA_RUNTIME_HOURS_SMALL: set them, or turn billing off',
  )
  expect(
    stripeSettingsRefusalOf('stripe', {
      ...complete,
      SPYRIA_RUNTIME_HOURS_MEDIUM: '-1',
      SPYRIA_RUNTIME_HOURS_LARGE: 'lots',
    }),
  ).toBe('SPYRIA_RUNTIME_HOURS_MEDIUM, SPYRIA_RUNTIME_HOURS_LARGE must be a number of hours from 0, such as 40 or 7.5')
  for (const days of ['1.5', '-1', 'week'])
    expect(stripeSettingsRefusalOf('stripe', { ...complete, SPYRIA_RUNTIME_TRIAL_DAYS: days })).toBe(
      'SPYRIA_RUNTIME_TRIAL_DAYS must be a whole number of days from 0, such as 7',
    )
  expect(stripeSettingsRefusalOf('off', {})).toBeUndefined()
})
