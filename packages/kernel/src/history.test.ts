import { expect, test } from 'bun:test'
import { chosenHistoryDays, historyPeriodDaysOn, historyPeriodLabelOf, isChosenHistoryDays } from './history.ts'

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

test('Starter keeps 90 days and Team keeps everything whatever was chosen, while Enterprise or no plan keeps the chosen period', () => {
  expect(historyPeriodDaysOn('starter', 365)).toBe(90)
  expect(historyPeriodDaysOn('team', 30)).toBeNull()
  expect(historyPeriodDaysOn('enterprise', 30)).toBe(30)
  expect(historyPeriodDaysOn(null, 730)).toBe(730)
  expect(historyPeriodDaysOn(null, null)).toBeNull()
})
