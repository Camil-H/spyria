import { expect, test } from 'bun:test'
import type { DomainError } from '@spyria/kernel'
import {
  chatHistoryNoticeOf,
  chosenHistoryDaysFrom,
  historyChoices,
  historyLabelOf,
  isHistoryChoosableOn,
  isShorterPeriod,
  originalGoneNoticeOf,
} from './history.ts'

const dayMilliseconds = 24 * 3_600_000
const now = Date.UTC(2026, 11, 21)
const daysAgo = (days: number) => now - days * dayMilliseconds
const refusalCodeOf = (work: () => unknown) => {
  try {
    work()
    return 'accepted'
  } catch (error) {
    return (error as DomainError).code
  }
}

test('the plan sets the period on Starter and Team; Enterprise and a workspace without a plan choose it', () => {
  expect((['starter', 'team', 'enterprise', null] as const).map(isHistoryChoosableOn)).toEqual([
    false,
    false,
    true,
    true,
  ])
})

test.each([
  ['enterprise', 30, 30],
  ['enterprise', null, null],
  [null, 2555, 2555],
] as const)('on %s, choosing %p keeps history for %p days', (plan, chosen, expected) => {
  expect(chosenHistoryDaysFrom(plan, chosen)).toBe(expected)
})

test.each([
  ['starter', 365, 'history_period_set_by_plan'],
  ['team', 30, 'history_period_set_by_plan'],
  ['enterprise', 45, 'history_period_not_valid'],
  ['enterprise', '90', 'history_period_not_valid'],
  ['enterprise', undefined, 'history_period_not_valid'],
] as const)('on %s, choosing %p is refused with %s', (plan, chosen, code) => {
  expect(refusalCodeOf(() => chosenHistoryDaysFrom(plan, chosen))).toBe(code)
})

test('the choices end with keeping history without limit', () => {
  expect(historyChoices.map(({ label }) => label)).toEqual([
    '30 days',
    '90 days',
    '1 year',
    '2 years',
    '5 years',
    '7 years',
    'Without limit',
  ])
  expect([historyLabelOf(90), historyLabelOf(null)]).toEqual(['for 90 days', 'without limit'])
})

test('a period is shorter when it ends sooner than the current one, and a limit is shorter than none', () => {
  expect([
    isShorterPeriod(30, 90),
    isShorterPeriod(365, null),
    isShorterPeriod(365, 90),
    isShorterPeriod(null, 30),
  ]).toEqual([true, true, false, false])
})

test('a reply whose original is gone names the period that removed it', () => {
  expect(originalGoneNoticeOf(90)).toBe('The original message is older than 90 days')
  expect(originalGoneNoticeOf(null)).toBe('The original message is no longer kept')
})

test.each([
  ['a chat newer than the period', { periodDays: 90, chatCreatedAt: daysAgo(30), hasMessages: true }, null],
  ['a workspace without a period', { periodDays: null, chatCreatedAt: daysAgo(900), hasMessages: true }, null],
  [
    'an older chat with messages left',
    { periodDays: 90, chatCreatedAt: daysAgo(120), hasMessages: true },
    'Messages older than 90 days are hidden',
  ],
  [
    'an older chat emptied within the 7 days before deletion',
    { periodDays: 90, chatCreatedAt: daysAgo(95), hasMessages: false },
    'Messages older than 90 days are hidden',
  ],
  [
    'an older chat with none left after deletion',
    { periodDays: 365, chatCreatedAt: daysAgo(400), hasMessages: false },
    'Messages older than 1 year were deleted',
  ],
] as const)('the top of %s shows %p', (_, chat, notice) => {
  expect(chatHistoryNoticeOf({ ...chat, now })).toBe(notice)
})
