import { expect, test } from 'bun:test'
import {
  addsPaidSeat,
  freeSeatsOf,
  prorationDateOf,
  renewalSeatsOf,
  seatControlsOf,
  seatsAtRenewalFrom,
  seatsToBuyFrom,
  seatTakingOf,
  startOfUtcDay,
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

test('adding a seat first keeps a free seat that would end at renewal, then buys one; removing one ends a free seat at renewal, never one in use', () => {
  expect(seatControlsOf({ seatsInUse: 3, seatsPaid: 5 }, 5)).toEqual({
    available: 2,
    endingAtRenewal: 0,
    add: { kind: 'buy' },
    remove: { kind: 'keep', seatsAtRenewal: 4 },
  })
  expect(seatControlsOf({ seatsInUse: 3, seatsPaid: 5 }, null)).toEqual({
    available: 2,
    endingAtRenewal: 2,
    add: { kind: 'keep', seatsAtRenewal: 4 },
    remove: null,
  })
  expect(seatControlsOf({ seatsInUse: 0, seatsPaid: 1 }, null)).toMatchObject({ endingAtRenewal: 0, remove: null })
  expect(seatControlsOf({ seatsInUse: 4, seatsPaid: 3 }, null)).toMatchObject({ available: 0, add: { kind: 'buy' } })
})
