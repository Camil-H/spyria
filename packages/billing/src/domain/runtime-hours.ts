import { RuntimeLimitNotValid } from './errors.ts'
import { type HostSize, hostSizes } from './plans.ts'
import { startOfUtcDay } from './seats.ts'

export type SizeFigures<Value = number> = Readonly<Record<HostSize, Value>>

export type RuntimeOffer = Readonly<{
  includedHours: SizeFigures
  trialDays: number
  pricePerHour: SizeFigures
  currency: string
}>

export type RuntimeLimit = Readonly<{ kind: 'default' } | { kind: 'amount'; amount: number } | { kind: 'none' }>

export type RuntimeSizeMonth = Readonly<{
  size: HostSize
  allowanceSeconds: number
  usedSeconds: number
  extraSeconds: number
  extraCost: number
}>

export type RuntimeMonth = Readonly<{
  isTrial: boolean
  isExtraPaused: boolean
  trialDays: number
  currency: string
  sizes: readonly RuntimeSizeMonth[]
  extraCost: number
  defaultLimit: number
  limit: RuntimeLimit
  limitAmount: number | null
  usedUpSizes: readonly HostSize[]
}>

const secondsPerHour = 3600
const dayMilliseconds = 24 * 60 * 60 * 1000
const mostLimitAmount = 100_000_000
const mostCatchUpDays = 31
export const meterSettleMilliseconds = 60 * 60 * 1000
export const meterResendMilliseconds = 23 * 60 * 60 * 1000
export const runtimeReportsRetryMilliseconds = 60 * 60 * 1000

export const noSeconds: SizeFigures = { small: 0, medium: 0, large: 0 }

export const monthStartOf = (instant: Date) => new Date(Date.UTC(instant.getUTCFullYear(), instant.getUTCMonth(), 1))

const daysInMonthOf = (instant: Date) =>
  new Date(Date.UTC(instant.getUTCFullYear(), instant.getUTCMonth() + 1, 0)).getUTCDate()

export const allowanceSecondsOf = (offer: RuntimeOffer, trialStart: Date | null): SizeFigures => {
  const share = trialStart ? offer.trialDays / daysInMonthOf(trialStart) : 1
  const allowanceOf = (size: HostSize) => Math.floor(offer.includedHours[size] * secondsPerHour * share)
  return { small: allowanceOf('small'), medium: allowanceOf('medium'), large: allowanceOf('large') }
}

export const monthlyAllowancePriceOf = (offer: RuntimeOffer) => {
  const allowance = allowanceSecondsOf(offer, null)
  return Math.round(
    hostSizes.reduce((total, size) => total + (allowance[size] / secondsPerHour) * offer.pricePerHour[size], 0),
  )
}

export const extraSecondsOf = (allowance: SizeFigures, used: SizeFigures): SizeFigures => ({
  small: Math.max(used.small - allowance.small, 0),
  medium: Math.max(used.medium - allowance.medium, 0),
  large: Math.max(used.large - allowance.large, 0),
})

export const runtimeMonthOf = ({
  offer,
  usedSeconds,
  limit,
  trialStart,
  isExtraPaused,
}: {
  offer: RuntimeOffer
  usedSeconds: SizeFigures
  limit: RuntimeLimit
  trialStart: Date | null
  isExtraPaused: boolean
}): RuntimeMonth => {
  const isTrial = trialStart !== null
  const allowance = allowanceSecondsOf(offer, trialStart)
  const extra = isTrial ? noSeconds : extraSecondsOf(allowance, usedSeconds)
  const sizes = hostSizes.map((size) => ({
    size,
    allowanceSeconds: allowance[size],
    usedSeconds: usedSeconds[size],
    extraSeconds: extra[size],
    extraCost: Math.round((extra[size] * offer.pricePerHour[size]) / secondsPerHour),
  }))
  const extraCost = sizes.reduce((total, size) => total + size.extraCost, 0)
  const defaultLimit = monthlyAllowancePriceOf(offer)
  const limitAmount =
    isTrial || isExtraPaused ? 0 : limit.kind === 'none' ? null : limit.kind === 'amount' ? limit.amount : defaultLimit
  const isLimitReached = limitAmount !== null && extraCost >= limitAmount
  return {
    isTrial,
    isExtraPaused,
    trialDays: offer.trialDays,
    currency: offer.currency,
    sizes,
    extraCost,
    defaultLimit,
    limit,
    limitAmount,
    usedUpSizes: isLimitReached
      ? sizes.filter((size) => size.usedSeconds >= size.allowanceSeconds).map(({ size }) => size)
      : [],
  }
}

export const runtimeLimitFrom = (value: unknown): RuntimeLimit => {
  const { kind, amount } = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
  if (kind === 'default' || kind === 'none') return { kind }
  if (kind === 'amount' && typeof amount === 'number' && Number.isSafeInteger(amount))
    if (amount >= 0 && amount <= mostLimitAmount) return { kind, amount }
  throw new RuntimeLimitNotValid()
}

export const lastFinishedDayOf = (now: Date) => new Date(startOfUtcDay(now).getTime() - dayMilliseconds)

export const runtimeReportDaysOf = (lastReportedDay: Date | null, lastDay: Date): readonly Date[] => {
  if (!lastReportedDay) return [lastDay]
  const oldestCaughtUp = new Date(lastDay.getTime() - mostCatchUpDays * dayMilliseconds)
  const reportedUntil = lastReportedDay > oldestCaughtUp ? lastReportedDay : oldestCaughtUp
  const days: Date[] = []
  let month = monthStartOf(new Date(reportedUntil.getTime() + dayMilliseconds))
  while (month <= lastDay) {
    const nextMonth = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1))
    const lastDayOfMonth = new Date(nextMonth.getTime() - dayMilliseconds)
    const day = lastDayOfMonth < lastDay ? lastDayOfMonth : lastDay
    if (day > reportedUntil) days.push(day)
    month = nextMonth
  }
  return days
}

export const endOfUtcDay = (day: Date) => new Date(startOfUtcDay(day).getTime() + dayMilliseconds)

const meterGraceMilliseconds = 71 * 60 * 60 * 1000

export const meterStampOf = (day: Date, now: Date) => {
  const dayEnd = endOfUtcDay(day)
  const lastSecond = new Date(dayEnd.getTime() - 1000)
  return lastSecond <= now && now.getTime() - dayEnd.getTime() < meterGraceMilliseconds ? lastSecond : now
}
