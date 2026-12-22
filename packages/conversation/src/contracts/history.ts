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
  markHiddenHistory(limit: number): Promise<number>
  deletionCutoff(): Promise<Date | null>
  deleteExpiredMessages(limit: number, before: Date): Promise<Omit<ExpiredHistory, 'agentEvents'>>
  deleteExpiredAgentEvents(limit: number, before: Date): Promise<number>
  recordExpired(expired: ExpiredHistory & { before: Date }): Promise<void>
  scheduleNextRun(at: Date): Promise<void>
}

export type HistorySettingsTransactor = Transactor<HistorySettings>
export type ExpiringHistoryTransactor = Transactor<ExpiringHistory>
