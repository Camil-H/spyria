import { expect, test } from 'bun:test'
import { chosenHistoryDays, historyPeriodLabelOf, historySinceOf, isChosenHistoryDays } from './history.ts'

test('a history period reads in days below a year and in years from a year', () => {
  expect(chosenHistoryDays.map(historyPeriodLabelOf)).toEqual([
    '30 days',
    '90 days',
    '1 year',
    '2 years',
    '5 years',
    '7 years',
  ])
})

test('only the offered periods can be chosen', () => {
  expect([30, 90, 365, 730, 1825, 2555].every(isChosenHistoryDays)).toBe(true)
  expect([0, 7, 45, 100, 3650, '90', null].some(isChosenHistoryDays)).toBe(false)
})

test('history is kept since the start of the day the period began, or since always without a period', () => {
  const now = Date.UTC(2026, 11, 21, 15, 30)
  expect(historySinceOf(90, now)).toBe(Date.UTC(2026, 8, 22))
  expect(historySinceOf(null, now)).toBeNull()
})
