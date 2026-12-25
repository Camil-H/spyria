import { expect, test } from 'bun:test'
import {
  addsPaidSeat,
  freeSeatsOf,
  isSeatChangeAllowed,
  prorationDateOf,
  renewalSeatsOf,
  seatAdditionOf,
  seatChangeOf,
  seatInvoiceMemoOf,
  seatPlanOf,
  seatsAtRenewalFrom,
  seatsToBuyFrom,
  seatTakingOf,
  startOfUtcDay,
  steppedSeatChangeOf,
} from './seats.ts'

test('a seat purchase is dated at 00:00 UTC of the day it is bought', () => {
  expect(startOfUtcDay(new Date('2026-12-21T23:59:59.999Z'))).toEqual(new Date('2026-12-21T00:00:00.000Z'))
  expect(startOfUtcDay(new Date('2026-12-22T00:00:00.000Z'))).toEqual(new Date('2026-12-22T00:00:00.000Z'))
  expect(startOfUtcDay(new Date('2026-12-21T01:30:00+05:00'))).toEqual(new Date('2026-12-20T00:00:00.000Z'))
})

test('a seat bought on the day the period starts is prorated from the start of the period, never before it', () => {
  const periodStart = new Date('2026-12-21T09:15:00Z')
  expect(prorationDateOf(new Date('2026-12-21T18:00:00Z'), periodStart)).toEqual(periodStart)
  expect(prorationDateOf(new Date('2026-12-24T18:00:00Z'), periodStart)).toEqual(new Date('2026-12-24T00:00:00Z'))
})

test('a free seat is taken before a seat is bought', () => {
  expect(seatTakingOf({ seatsInUse: 5, seatsPaid: 6 })).toEqual({ kind: 'free' })
  expect(seatTakingOf({ seatsInUse: 6, seatsPaid: 6 })).toEqual({ kind: 'free' })
  expect(seatTakingOf({ seatsInUse: 7, seatsPaid: 6 })).toEqual({ kind: 'purchase', seats: 1, seatsAfter: 7 })
  expect(seatTakingOf({ seatsInUse: 9, seatsPaid: 6 })).toEqual({ kind: 'purchase', seats: 3, seatsAfter: 9 })
  expect(freeSeatsOf({ seatsInUse: 4, seatsPaid: 6 })).toBe(2)
  expect(freeSeatsOf({ seatsInUse: 8, seatsPaid: 6 })).toBe(0)
})

test('an invite adds a paid seat once the seats in use and the pending invites fill the seats paid', () => {
  expect(addsPaidSeat({ seatsInUse: 4, seatsPaid: 6 }, 1)).toBe(false)
  expect(addsPaidSeat({ seatsInUse: 4, seatsPaid: 6 }, 2)).toBe(true)
  expect(addsPaidSeat({ seatsInUse: 6, seatsPaid: 6 }, 0)).toBe(true)
})

test('seats bought in advance are a whole number from 1 to 1000', () => {
  expect(seatsToBuyFrom(3)).toBe(3)
  for (const seats of [0, -1, 1.5, '3', 1001, null])
    expect(() => seatsToBuyFrom(seats)).toThrow('Buy from 1 to 1000 seats at a time')
})

test('the seats kept at renewal go from the seats in use to the seats paid, and renewal never drops a seat in use', () => {
  expect(seatsAtRenewalFrom(5, { seatsInUse: 4, seatsPaid: 7 })).toBe(5)
  expect(() => seatsAtRenewalFrom(3, { seatsInUse: 4, seatsPaid: 7 })).toThrow(
    'Keep from 4 seats, the ones in use, to 7, the seats paid for this period',
  )
  expect(() => seatsAtRenewalFrom(8, { seatsInUse: 4, seatsPaid: 7 })).toThrow()
  expect(renewalSeatsOf({ seatsInUse: 4, seatsPaid: 7 }, null)).toBe(4)
  expect(renewalSeatsOf({ seatsInUse: 4, seatsPaid: 7 }, 6)).toBe(6)
  expect(renewalSeatsOf({ seatsInUse: 6, seatsPaid: 7 }, 5)).toBe(6)
  expect(renewalSeatsOf({ seatsInUse: 0, seatsPaid: 0 }, null)).toBe(1)
})

test('adding seats first keeps free seats that would end at renewal, then buys the rest', () => {
  const ending = seatPlanOf({ seatsInUse: 3, seatsPaid: 5 }, null)
  expect(ending).toEqual({ available: 2, endingAtRenewal: 2, seatsAtRenewal: 3, mostRemovable: 0 })
  expect(seatAdditionOf(ending, 1)).toEqual({ seatsKept: 1, seatsToBuy: 0 })
  expect(seatAdditionOf(ending, 4)).toEqual({ seatsKept: 2, seatsToBuy: 2 })
  const kept = seatPlanOf({ seatsInUse: 3, seatsPaid: 5 }, 5)
  expect(seatAdditionOf(kept, 2)).toEqual({ seatsKept: 0, seatsToBuy: 2 })
  expect(seatPlanOf({ seatsInUse: 4, seatsPaid: 3 }, null)).toMatchObject({ available: 0, endingAtRenewal: 0 })
})

test('removing seats ends free seats at renewal, never one in use and never the last one', () => {
  expect(seatPlanOf({ seatsInUse: 3, seatsPaid: 5 }, 5)).toMatchObject({ seatsAtRenewal: 5, mostRemovable: 2 })
  expect(seatPlanOf({ seatsInUse: 3, seatsPaid: 5 }, 4)).toMatchObject({ seatsAtRenewal: 4, mostRemovable: 1 })
  expect(seatPlanOf({ seatsInUse: 0, seatsPaid: 1 }, null)).toMatchObject({ endingAtRenewal: 0, mostRemovable: 0 })
})

test('a seat change adds seats when positive and removes them when negative, within what can be removed', () => {
  const plan = seatPlanOf({ seatsInUse: 3, seatsPaid: 5 }, 5)
  expect(seatChangeOf(2)).toEqual({ direction: 'add', seats: 2 })
  expect(seatChangeOf(-2)).toEqual({ direction: 'remove', seats: 2 })
  expect(isSeatChangeAllowed(plan, -2)).toBe(true)
  for (const change of [0, -3, 1001, 1.5, Number.NaN]) expect(isSeatChangeAllowed(plan, change)).toBe(false)
  expect(steppedSeatChangeOf(plan, -3)).toBe(-2)
  expect(steppedSeatChangeOf(plan, 1001)).toBe(1000)
  const allEnding = seatPlanOf({ seatsInUse: 1, seatsPaid: 3 }, null)
  expect(allEnding).toEqual({ available: 2, endingAtRenewal: 2, seatsAtRenewal: 1, mostRemovable: 0 })
  expect(isSeatChangeAllowed(allEnding, -1)).toBe(false)
  expect(steppedSeatChangeOf(allEnding, -1)).toBe(0)
})

test('the invoice of a seat bought after the trial says how many seats were added, from which day, and the new total', () => {
  const paid = {
    purchasedAt: new Date('2026-12-25T23:30:00Z'),
    proratedFrom: new Date('2026-12-25T00:00:00Z'),
    trialEndsAt: new Date('2026-12-01T00:00:00Z'),
  }
  expect(seatInvoiceMemoOf({ ...paid, seats: 1, seatsAfter: 3 })).toBe(
    '1 seat added on Dec 25, 2026, bringing the workspace to 3 seats. This invoice charges the added seat from that day until the next renewal.',
  )
  expect(seatInvoiceMemoOf({ ...paid, seats: 2, seatsAfter: 4, trialEndsAt: null })).toBe(
    '2 seats added on Dec 25, 2026, bringing the workspace to 4 seats. This invoice charges the added seats from that day until the next renewal.',
  )
})

test('the invoice of a seat bought during the trial says nothing is charged until the trial ends', () => {
  const trial = {
    seats: 1,
    seatsAfter: 2,
    purchasedAt: new Date('2026-12-30T12:00:00Z'),
    proratedFrom: new Date('2026-12-30T00:00:00Z'),
    trialEndsAt: new Date('2026-12-31T00:00:00Z'),
  }
  expect(seatInvoiceMemoOf(trial)).toBe(
    'Free trial: the workspace now has 2 seats. Nothing is charged until the trial ends, then each seat is billed.',
  )
  expect(seatInvoiceMemoOf({ ...trial, purchasedAt: trial.trialEndsAt })).toStartWith('1 seat added on Dec 30, 2026')
})
