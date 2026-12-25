import { SeatCountNotValid } from './errors.ts'

const dayMilliseconds = 24 * 60 * 60 * 1000
export const mostSeatsBoughtAtOnce = 1000

export type SeatCount = Readonly<{ seatsInUse: number; seatsPaid: number }>
export type SeatTaking = Readonly<{ kind: 'free' }> | Readonly<{ kind: 'purchase'; seats: number; seatsAfter: number }>

export const startOfUtcDay = (instant: Date) =>
  new Date(Math.floor(instant.getTime() / dayMilliseconds) * dayMilliseconds)

export const prorationDateOf = (purchasedAt: Date, currentPeriodStart: Date) =>
  new Date(Math.max(startOfUtcDay(purchasedAt).getTime(), currentPeriodStart.getTime()))

export const freeSeatsOf = ({ seatsInUse, seatsPaid }: SeatCount) => Math.max(seatsPaid - seatsInUse, 0)

export const seatTakingOf = ({ seatsInUse, seatsPaid }: SeatCount): SeatTaking =>
  seatsInUse <= seatsPaid
    ? { kind: 'free' }
    : { kind: 'purchase', seats: seatsInUse - seatsPaid, seatsAfter: seatsInUse }

export const addsPaidSeat = ({ seatsInUse, seatsPaid }: SeatCount, pendingInvites: number) =>
  seatsInUse + pendingInvites >= seatsPaid

export const seatsToBuyFrom = (value: unknown) => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > mostSeatsBoughtAtOnce)
    throw new SeatCountNotValid(`Buy from 1 to ${mostSeatsBoughtAtOnce} seats at a time`)
  return value
}

export const seatsAtRenewalFrom = (value: unknown, { seatsInUse, seatsPaid }: SeatCount) => {
  const fewest = Math.max(seatsInUse, 1)
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < fewest ||
    value > Math.max(seatsPaid, fewest)
  )
    throw new SeatCountNotValid(
      `Keep from ${fewest} seats, the ones in use, to ${Math.max(seatsPaid, fewest)}, the seats paid for this period`,
    )
  return value
}

export const renewalSeatsOf = ({ seatsInUse }: SeatCount, keptAtRenewal: number | null) =>
  Math.max(seatsInUse, keptAtRenewal ?? 0, 1)

export type SeatPlan = Readonly<{
  available: number
  endingAtRenewal: number
  seatsAtRenewal: number
  mostRemovable: number
}>

export type SeatAddition = Readonly<{ seatsKept: number; seatsToBuy: number }>

export const seatPlanOf = (count: SeatCount, keptAtRenewal: number | null): SeatPlan => {
  const seatsAtRenewal = renewalSeatsOf(count, keptAtRenewal)
  return {
    available: freeSeatsOf(count),
    endingAtRenewal: Math.max(count.seatsPaid - seatsAtRenewal, 0),
    seatsAtRenewal,
    mostRemovable: seatsAtRenewal - Math.max(count.seatsInUse, 1),
  }
}

export const seatAdditionOf = (plan: SeatPlan, seats: number): SeatAddition => {
  const seatsKept = Math.min(seats, plan.endingAtRenewal)
  return { seatsKept, seatsToBuy: seats - seatsKept }
}

export type SeatChange = Readonly<{ direction: 'add' | 'remove'; seats: number }>

export const seatChangeOf = (change: number): SeatChange =>
  change < 0 ? { direction: 'remove', seats: -change } : { direction: 'add', seats: change }

export const fewestSeatChangeOf = (plan: SeatPlan) => Math.min(-plan.mostRemovable, 0) || 0

export const isSeatChangeAllowed = (plan: SeatPlan, change: number) =>
  Number.isSafeInteger(change) && change !== 0 && change >= fewestSeatChangeOf(plan) && change <= mostSeatsBoughtAtOnce

export const steppedSeatChangeOf = (plan: SeatPlan, change: number) =>
  Math.min(Math.max(change, fewestSeatChangeOf(plan)), mostSeatsBoughtAtOnce)

export type SeatInvoice = Readonly<{
  seats: number
  seatsAfter: number
  purchasedAt: Date
  proratedFrom: Date
  trialEndsAt: Date | null
}>

const utcDayFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC',
  month: 'short',
  day: 'numeric',
  year: 'numeric',
})

const seatsNamed = (seats: number) => (seats === 1 ? '1 seat' : `${seats} seats`)

export const isBoughtInTrial = ({ purchasedAt, trialEndsAt }: Pick<SeatInvoice, 'purchasedAt' | 'trialEndsAt'>) =>
  trialEndsAt !== null && purchasedAt.getTime() < trialEndsAt.getTime()

export const seatInvoiceMemoOf = (invoice: SeatInvoice) =>
  isBoughtInTrial(invoice)
    ? `Free trial: the workspace now has ${seatsNamed(invoice.seatsAfter)}. Nothing is charged until the trial ends, then each seat is billed.`
    : `${seatsNamed(invoice.seats)} added on ${utcDayFormat.format(invoice.proratedFrom)}, bringing the workspace to ${seatsNamed(invoice.seatsAfter)}. This invoice charges the added ${invoice.seats === 1 ? 'seat' : 'seats'} from that day until the next renewal.`
