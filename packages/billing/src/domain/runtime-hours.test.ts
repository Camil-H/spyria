import { expect, test } from 'bun:test'
import {
  allowanceSecondsOf,
  extraSecondsOf,
  lastFinishedDayOf,
  meterStampOf,
  monthlyAllowancePriceOf,
  noSeconds,
  type RuntimeOffer,
  runtimeLimitFrom,
  runtimeMonthOf,
  runtimeReportDaysOf,
} from './runtime-hours.ts'

const hour = 3600
const offer: RuntimeOffer = {
  includedHours: { small: 30, medium: 12, large: 1.5 },
  trialDays: 7,
  pricePerHour: { small: 50, medium: 200, large: 800 },
  currency: 'usd',
}

const monthOf = (
  usedSeconds: Partial<Record<'small' | 'medium' | 'large', number>>,
  overrides: Partial<Parameters<typeof runtimeMonthOf>[0]> = {},
) =>
  runtimeMonthOf({
    offer,
    usedSeconds: { ...noSeconds, ...usedSeconds },
    limit: { kind: 'default' },
    trialStart: null,
    isExtraPaused: false,
    ...overrides,
  })

test("each size's monthly allowance is the plan's fixed hours of that size, in seconds, and never uses another size's", () => {
  expect(allowanceSecondsOf(offer, false)).toEqual({ small: 30 * hour, medium: 12 * hour, large: 1.5 * hour })
  expect(
    extraSecondsOf(allowanceSecondsOf(offer, false), { small: 31 * hour, medium: 2 * hour, large: 1.5 * hour + 1 }),
  ).toEqual({ small: hour, medium: 0, large: 1 })
})

test('the extra hours of each size cost its own hourly price, counted by the second and rounded to the smallest unit of the currency', () => {
  const month = monthOf({ small: 30 * hour + 72, medium: 13 * hour })
  expect(month.sizes).toEqual([
    { size: 'small', allowanceSeconds: 30 * hour, usedSeconds: 30 * hour + 72, extraSeconds: 72, extraCost: 1 },
    { size: 'medium', allowanceSeconds: 12 * hour, usedSeconds: 13 * hour, extraSeconds: hour, extraCost: 200 },
    { size: 'large', allowanceSeconds: 1.5 * hour, usedSeconds: 0, extraSeconds: 0, extraCost: 0 },
  ])
  expect(month.extraCost).toBe(201)
  expect(monthOf({ small: 30 * hour + 1 }).extraCost).toBe(0)
})

test("the default limit is the price of the month's allowance of every size", () => {
  expect(monthlyAllowancePriceOf(offer)).toBe(30 * 50 + 12 * 200 + 1.5 * 800)
  expect(monthOf({}).limitAmount).toBe(5100)
  expect(monthOf({}, { limit: { kind: 'amount', amount: 700 } }).limitAmount).toBe(700)
  expect(monthOf({}, { limit: { kind: 'none' } }).limitAmount).toBeNull()
})

test("a size is used up only once its allowance and the month's limit are both used", () => {
  const atLimit = { small: 30 * hour + 2 * hour, medium: 12 * hour, large: 0 }
  expect(monthOf(atLimit, { limit: { kind: 'amount', amount: 100 } }).usedUpSizes).toEqual(['small', 'medium'])
  expect(monthOf(atLimit, { limit: { kind: 'amount', amount: 101 } }).usedUpSizes).toEqual([])
  expect(monthOf(atLimit).usedUpSizes).toEqual([])
  expect(monthOf({ small: 1000 * hour }, { limit: { kind: 'none' } }).usedUpSizes).toEqual([])
})

test('a limit of zero stops each size at its allowance, so a size with no included hours never starts', () => {
  const zero = { limit: { kind: 'amount', amount: 0 } } as const
  expect(monthOf({ small: 30 * hour - 1 }, zero).usedUpSizes).toEqual([])
  expect(monthOf({ small: 30 * hour }, zero).usedUpSizes).toEqual(['small'])
  const noLarge = { ...offer, includedHours: { ...offer.includedHours, large: 0 } }
  expect(monthOf({}, { ...zero, offer: noLarge }).usedUpSizes).toEqual(['large'])
})

test('while the invoice of extra hours is past due, each size stops at its allowance whatever the limit', () => {
  const paused = { limit: { kind: 'none' }, isExtraPaused: true } as const
  expect(monthOf({ small: 30 * hour - 1 }, paused)).toMatchObject({ isExtraPaused: true, usedUpSizes: [] })
  expect(monthOf({ small: 30 * hour + hour }, paused)).toMatchObject({ limitAmount: 0, usedUpSizes: ['small'] })
})

test('the trial caps each size at its trial days of included hours, 7 by default, counted on a 4-week month and rounded to whole hours, with no extra billed whatever the limit', () => {
  const trialStart = new Date('2026-11-10T08:00:00Z')
  expect(allowanceSecondsOf(offer, true)).toEqual({ small: 8 * hour, medium: 3 * hour, large: 0 })
  const listedOffer = { ...offer, includedHours: { small: 40, medium: 20, large: 5 } }
  const trialAllowance = 10 * hour
  expect(allowanceSecondsOf(listedOffer, true)).toEqual({ small: trialAllowance, medium: 5 * hour, large: hour })
  expect(allowanceSecondsOf({ ...offer, trialDays: 14 }, true).small).toBe(15 * hour)
  expect(allowanceSecondsOf({ ...offer, trialDays: 0 }, true)).toEqual(noSeconds)
  expect(monthOf({}, { trialStart, offer: { ...offer, trialDays: 14 } }).trialDays).toBe(14)
  const inTrial = { trialStart, offer: listedOffer, limit: { kind: 'none' } } as const
  expect(monthOf({ small: trialAllowance - 1 }, inTrial)).toMatchObject({ isTrial: true, usedUpSizes: [] })
  const used = monthOf({ small: trialAllowance + hour }, inTrial)
  expect(used).toMatchObject({ isTrial: true, extraCost: 0, limitAmount: 0, usedUpSizes: ['small'] })
  expect(used.sizes[0]).toMatchObject({ extraSeconds: 0, extraCost: 0 })
})

test('an Admin sets the limit to the default, no limit, or a whole amount from 0', () => {
  expect(runtimeLimitFrom({ kind: 'default' })).toEqual({ kind: 'default' })
  expect(runtimeLimitFrom({ kind: 'none', amount: 5 })).toEqual({ kind: 'none' })
  expect(runtimeLimitFrom({ kind: 'amount', amount: 0 })).toEqual({ kind: 'amount', amount: 0 })
  expect(runtimeLimitFrom({ kind: 'amount', amount: 2500 })).toEqual({ kind: 'amount', amount: 2500 })
  for (const limit of [
    undefined,
    'none',
    { kind: 'amount' },
    { kind: 'amount', amount: -1 },
    { kind: 'amount', amount: 1.5 },
    { kind: 'amount', amount: '10' },
    { kind: 'amount', amount: 100_000_001 },
    { kind: 'lots' },
  ])
    expect(() => runtimeLimitFrom(limit)).toThrow(
      "The limit on extra runtime hours is the default, no limit, or an amount from 0 up to 100,000,000 of the currency's smallest unit",
    )
})

test('the daily report covers the last finished day, and catches up the last day of each month it missed back to a month before, the oldest Stripe still accepts', () => {
  const day = (iso: string) => new Date(`${iso}T00:00:00Z`)
  const yesterday = lastFinishedDayOf(new Date('2026-12-21T00:10:00Z'))
  expect(yesterday).toEqual(day('2026-12-20'))
  expect(runtimeReportDaysOf(null, yesterday)).toEqual([day('2026-12-20')])
  expect(runtimeReportDaysOf(day('2026-12-19'), yesterday)).toEqual([day('2026-12-20')])
  expect(runtimeReportDaysOf(day('2026-12-20'), yesterday)).toEqual([])
  expect(runtimeReportDaysOf(day('2026-12-20'), day('2026-12-18'))).toEqual([])
  expect(runtimeReportDaysOf(day('2026-11-28'), yesterday)).toEqual([day('2026-11-30'), day('2026-12-20')])
  expect(runtimeReportDaysOf(day('2026-11-30'), day('2026-11-30'))).toEqual([])
  expect(runtimeReportDaysOf(day('2026-11-29'), day('2026-11-30'))).toEqual([day('2026-11-30')])
  expect(runtimeReportDaysOf(day('2026-11-19'), yesterday)).toEqual([day('2026-11-30'), day('2026-12-20')])
  expect(runtimeReportDaysOf(day('2026-09-30'), yesterday)).toEqual([day('2026-11-30'), day('2026-12-20')])
  expect(runtimeReportDaysOf(day('2026-09-30'), day('2026-11-10'))).toEqual([day('2026-10-31'), day('2026-11-10')])
  expect(runtimeReportDaysOf(day('2026-10-15'), day('2026-12-31'))).toEqual([day('2026-12-31')])
})

test("a day's report is stamped at its last second while Stripe still counts it on that day's period, and when it is sent once that grace has passed", () => {
  const day = new Date('2026-11-30T00:00:00Z')
  const lastSecond = new Date('2026-11-30T23:59:59Z')
  expect(meterStampOf(day, new Date('2026-12-01T09:00:00Z'))).toEqual(lastSecond)
  expect(meterStampOf(day, new Date('2026-12-03T22:59:00Z'))).toEqual(lastSecond)
  expect(meterStampOf(day, new Date('2026-12-03T23:00:00Z'))).toEqual(new Date('2026-12-03T23:00:00Z'))
  expect(meterStampOf(day, new Date('2026-11-30T15:00:00Z'))).toEqual(new Date('2026-11-30T15:00:00Z'))
})
