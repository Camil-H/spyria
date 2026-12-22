import type { MemberId, Transactor, WorkspacePermission } from '@spyria/kernel'
import type { ExpiredHistory, HistoryPlan } from '../domain/history.ts'

export type HistorySettingRow = Readonly<{ periodDays: number | null; chosenDays: number | null; plan: HistoryPlan }>

type HistorySettings = {
  permissions(memberId: MemberId): Promise<readonly WorkspacePermission[]>
  read(): Promise<HistorySettingRow>
  lock(): Promise<HistorySettingRow>
  choose(days: number | null, actorId: MemberId): Promise<void>
}

type ExpiringHistory = {
  keepHistoryAfterBillingChange(): Promise<void>
  deleteExpiredMessages(limit: number): Promise<Omit<ExpiredHistory, 'agentEvents'> & { before: Date | null }>
  deleteExpiredAgentEvents(limit: number): Promise<number>
  recordExpired(expired: ExpiredHistory & { before: Date }): Promise<void>
  scheduleNextRun(delayMilliseconds: number): Promise<void>
}

export type HistorySettingsTransactor = Transactor<HistorySettings>
export type ExpiringHistoryTransactor = Transactor<ExpiringHistory>
