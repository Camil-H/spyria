import { expect, test } from 'bun:test'
import { startingPlanOf, workspacePlanFrom } from './plans.ts'

const refusalOf = (value: unknown) => {
  try {
    workspacePlanFrom(value)
  } catch (error) {
    return { code: (error as { code?: string }).code, message: (error as Error).message }
  }
  return undefined
}

test('the operator sets any plan, with no included runtime hours meaning no cap', () => {
  expect(workspacePlanFrom({ plan: 'starter' })).toEqual({ plan: 'starter', includedRuntimeHours: null })
  expect(workspacePlanFrom({ plan: 'team', includedRuntimeHours: null })).toEqual({
    plan: 'team',
    includedRuntimeHours: null,
  })
  expect(workspacePlanFrom({ plan: 'enterprise' })).toEqual({ plan: 'enterprise', includedRuntimeHours: null })
})

test('Enterprise takes its included runtime hours for each host size', () => {
  expect(
    workspacePlanFrom({ plan: 'enterprise', includedRuntimeHours: { small: 400, medium: 100, large: 0 } }),
  ).toEqual({ plan: 'enterprise', includedRuntimeHours: { small: 400, medium: 100, large: 0 } })
})

test('a plan that is not known, or hours outside Enterprise, are refused with the reason', () => {
  for (const value of [undefined, 'enterprise', { plan: 'free' }, { plan: 'Enterprise' }])
    expect(refusalOf(value)).toEqual({
      code: 'plan_not_valid',
      message: 'The plan is one of starter, team, enterprise',
    })
  expect(refusalOf({ plan: 'team', includedRuntimeHours: { small: 1, medium: 1, large: 1 } })).toEqual({
    code: 'plan_not_valid',
    message: 'Only Enterprise takes included runtime hours: Team has the hours of its seats',
  })
})

test('included runtime hours need a whole number from 0 for each size, and no other size', () => {
  const message = 'The included runtime hours are a whole number from 0 to 1000000 for each of small, medium, large'
  for (const includedRuntimeHours of [
    { small: 10, medium: 5 },
    { small: 10, medium: 5, large: 2, huge: 1 },
    { small: -1, medium: 5, large: 2 },
    { small: 1.5, medium: 5, large: 2 },
    { small: '10', medium: 5, large: 2 },
    { small: 1_000_001, medium: 5, large: 2 },
    [10, 5, 2],
    'lots',
  ])
    expect(refusalOf({ plan: 'enterprise', includedRuntimeHours })).toEqual({ code: 'plan_not_valid', message })
})

test('a workspace created with billing on starts on Starter, and with billing off on no plan', () => {
  expect(startingPlanOf('stripe')).toEqual({ plan: 'starter', includedRuntimeHours: null })
  expect(startingPlanOf('off')).toBeUndefined()
})
