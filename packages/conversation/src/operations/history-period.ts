import { type MemberId, requireWorkspacePermission } from '@spyria/kernel'
import type { HistorySettingsTransactor } from '../contracts/history.ts'
import { chosenHistoryDaysFrom, type HistorySetting, isHistoryChoosableOn } from '../domain/history.ts'

type Dependencies = { transactor: HistorySettingsTransactor }

export const readHistoryPeriod = ({ transactor }: Dependencies) =>
  transactor.run(async (settings): Promise<HistorySetting> => {
    const { periodDays, plan } = await settings.read()
    return { periodDays, isChoosable: isHistoryChoosableOn(plan) }
  })

export const chooseHistoryPeriod = (
  { transactor }: Dependencies,
  { memberId, periodDays }: { memberId: MemberId; periodDays: unknown },
) =>
  transactor.run(async (settings): Promise<HistorySetting> => {
    await requireWorkspacePermission(settings, memberId, 'history.manage')
    const { chosenDays, plan } = await settings.lock()
    const days = chosenHistoryDaysFrom(plan, periodDays)
    if (days !== chosenDays) await settings.choose(days, memberId)
    return { periodDays: days, isChoosable: true }
  })
