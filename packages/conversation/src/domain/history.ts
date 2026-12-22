import {
  chosenHistoryDays,
  type HistoryDays,
  historyGraceDays,
  historyPeriodLabelOf,
  isChosenHistoryDays,
} from '@spyria/kernel'
import { HistoryPeriodNotValid, HistoryPeriodSetByPlan } from './errors.ts'

export type HistoryPlan = 'starter' | 'team' | 'enterprise' | null
export type HistorySetting = Readonly<{ periodDays: number | null; isChoosable: boolean }>
export type ExpiredHistory = Readonly<{ messages: number; attachments: number; agentEvents: number }>

export const historyRunActorId = 'history.retention'
export const historyBatchSize = 500
const dayMilliseconds = 24 * 3_600_000
const historyRunAfterMidnightMilliseconds = 60_000

export const nextHistoryRunAt = (now: number) =>
  new Date((Math.floor(now / dayMilliseconds) + 1) * dayMilliseconds + historyRunAfterMidnightMilliseconds)

export const historyChoices: readonly Readonly<{ days: HistoryDays | null; label: string }>[] = [
  ...chosenHistoryDays.map((days) => ({ days, label: historyPeriodLabelOf(days) })),
  { days: null, label: 'Without limit' },
]

export const isHistoryChoosableOn = (plan: HistoryPlan) => plan !== 'starter' && plan !== 'team'

export const chosenHistoryDaysFrom = (plan: HistoryPlan, value: unknown): HistoryDays | null => {
  if (!isHistoryChoosableOn(plan)) throw new HistoryPeriodSetByPlan()
  if (value === null) return null
  if (!isChosenHistoryDays(value)) throw new HistoryPeriodNotValid()
  return value
}

export const isShorterPeriod = (chosen: number | null, current: number | null) =>
  chosen !== null && (current === null || chosen < current)

export const historyLabelOf = (periodDays: number | null) =>
  periodDays === null ? 'without limit' : `for ${historyPeriodLabelOf(periodDays)}`

export const originalGoneNoticeOf = (periodDays: number | null) =>
  periodDays === null
    ? 'The original message is no longer kept'
    : `The original message is older than ${historyPeriodLabelOf(periodDays)}`
export const olderMessagesHiddenNoticeOf = (periodDays: number) =>
  `Messages older than ${historyPeriodLabelOf(periodDays)} are hidden`
export const olderMessagesDeletedNoticeOf = (periodDays: number) =>
  `Messages older than ${historyPeriodLabelOf(periodDays)} were deleted`
export const shorterPeriodWarningOf = (periodDays: number) =>
  `Messages older than ${historyPeriodLabelOf(periodDays)} will be hidden at once and deleted ${historyGraceDays} days later. Making the period longer before then shows them again.`

export const chatHistoryNoticeOf = ({
  periodDays,
  hasHiddenHistory,
  hasExpiredHistory,
}: {
  periodDays: number | null
  hasHiddenHistory: boolean
  hasExpiredHistory: boolean
}) => {
  if (periodDays === null) return null
  if (hasHiddenHistory) return olderMessagesHiddenNoticeOf(periodDays)
  return hasExpiredHistory ? olderMessagesDeletedNoticeOf(periodDays) : null
}

export const historyPath = '/api/history'

export const isInChatFlow = (message: { threadRootId: string | null; originalHidden?: boolean }) =>
  message.threadRootId === null || message.originalHidden === true
