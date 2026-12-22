import { expect, test } from 'bun:test'
import type { DomainError } from '@spyria/kernel'
import {
  chatHistoryNoticeOf,
  chosenHistoryDaysFrom,
  historyChoices,
  historyLabelOf,
  isHistoryChoosableOn,
  isShorterPeriod,
  nextHistoryRunAt,
  originalGoneNoticeOf,
} from './history.ts'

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
  [
    'a chat with nothing hidden or deleted',
    { periodDays: 90, hasHiddenHistory: false, hasExpiredHistory: false },
    null,
  ],
  ['a workspace without a period', { periodDays: null, hasHiddenHistory: false, hasExpiredHistory: true }, null],
  [
    'a chat with hidden messages',
    { periodDays: 90, hasHiddenHistory: true, hasExpiredHistory: false },
    'Messages older than 90 days are hidden',
  ],
  [
    'a chat with hidden messages and others already deleted',
    { periodDays: 90, hasHiddenHistory: true, hasExpiredHistory: true },
    'Messages older than 90 days are hidden',
  ],
  [
    'a chat whose older messages were all deleted',
    { periodDays: 365, hasHiddenHistory: false, hasExpiredHistory: true },
    'Messages older than 1 year were deleted',
  ],
] as const)('the top of %s shows %p', (_, chat, notice) => {
  expect(chatHistoryNoticeOf(chat)).toBe(notice)
})

test.each([
  ['the afternoon', '2026-12-22T15:30:00.000Z', '2026-12-23T00:01:00.000Z'],
  ['just before midnight', '2026-12-22T23:59:59.999Z', '2026-12-23T00:01:00.000Z'],
  ['midnight', '2026-12-23T00:00:00.000Z', '2026-12-24T00:01:00.000Z'],
])('a history run in %s runs again just after the next UTC midnight', (_, now, next) => {
  expect(nextHistoryRunAt(Date.parse(now)).toISOString()).toBe(next)
})
