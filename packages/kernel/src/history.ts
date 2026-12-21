export const chosenHistoryDays = [30, 90, 365, 730, 1825, 2555] as const
export type HistoryDays = (typeof chosenHistoryDays)[number]
export const starterHistoryDays = 90
export const historyGraceDays = 7
export const historyJobType = 'history.retention'

const dayMilliseconds = 24 * 3_600_000
const daysInYear = 365

export const isChosenHistoryDays = (value: unknown): value is HistoryDays =>
  chosenHistoryDays.some((days) => days === value)

export const historyPeriodLabelOf = (days: number) => {
  if (days % daysInYear !== 0) return `${days} days`
  const years = days / daysInYear
  return years === 1 ? '1 year' : `${years} years`
}

export const historySinceOf = (periodDays: number | null, now: number) =>
  periodDays === null ? null : Math.floor((now - periodDays * dayMilliseconds) / dayMilliseconds) * dayMilliseconds

export const historyPeriodDaysOn = (plan: string | null, chosenDays: number | null) =>
  plan === 'starter' ? starterHistoryDays : plan === 'team' ? null : chosenDays
