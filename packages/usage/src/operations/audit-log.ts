import { type MemberId, requireWorkspacePermission } from '@spyria/kernel'
import type { AuditLog, AuditTransactor } from '../contracts/audit-log.ts'
import {
  type AuditFilter,
  type AuditPage,
  auditCursorOf,
  auditEntryOf,
  auditKindsOf,
  auditSweepIntervalMilliseconds,
  keepsRecordsLonger,
  keptSince,
  retentionDaysFrom,
} from '../domain/audit.ts'
import { AuditExportNotOnPlan, AuditRetentionNotOnPlan } from '../domain/errors.ts'

type Dependencies = { transactor: AuditTransactor }

type PageRequest = { memberId: MemberId; filter: AuditFilter; limit: number; now: Date }

const readPageIn = async (auditLog: AuditLog, { memberId, filter, limit, now }: PageRequest): Promise<AuditPage> => {
  await requireWorkspacePermission(auditLog, memberId, 'audit.view')
  const records = await auditLog.records({
    since: keptSince(filter.from, await auditLog.retentionDays(), now),
    until: filter.to,
    personId: filter.personId,
    kinds: auditKindsOf(filter.group),
    before: filter.cursor,
    limit: limit + 1,
  })
  const pageRecords = records.slice(0, limit)
  const lastRecord = pageRecords.at(-1)
  return {
    entries: pageRecords.map(auditEntryOf),
    nextCursor: records.length > limit && lastRecord ? auditCursorOf(lastRecord) : null,
  }
}

export const readAuditPage = ({ transactor }: Dependencies, request: PageRequest) =>
  transactor.run((auditLog) => readPageIn(auditLog, request))

export const readAuditExportPage = ({ transactor }: Dependencies, request: PageRequest) =>
  transactor.run(async (auditLog) => {
    const page = await readPageIn(auditLog, request)
    if (!(await auditLog.planLimits()).auditExport) throw new AuditExportNotOnPlan()
    return page
  })

export const readAuditRetention = ({ transactor }: Dependencies, { memberId }: { memberId: MemberId }) =>
  transactor.run(async (auditLog) => {
    await requireWorkspacePermission(auditLog, memberId, 'audit.view')
    return auditLog.retentionDays()
  })

export const setAuditRetention = (
  { transactor }: Dependencies,
  { memberId, retentionDays }: { memberId: MemberId; retentionDays: unknown },
) =>
  transactor.run(async (auditLog) => {
    await requireWorkspacePermission(auditLog, memberId, 'audit.manage')
    const days = retentionDaysFrom(retentionDays)
    const savedDays = await auditLog.retentionDays()
    if (days === savedDays) return days
    if (!keepsRecordsLonger(days, savedDays) && !(await auditLog.planLimits()).auditRetention)
      throw new AuditRetentionNotOnPlan()
    await auditLog.setRetentionDays(days, memberId)
    return days
  })

export const sweepAuditRecords = ({ transactor }: Dependencies) =>
  transactor.run(async (auditLog) => {
    const retentionDays = await auditLog.retentionDays()
    if (retentionDays !== null) await auditLog.deleteRecordsOlderThan(retentionDays)
    await auditLog.scheduleSweep(auditSweepIntervalMilliseconds)
  })
