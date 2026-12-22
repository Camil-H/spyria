import type { Transact, ZeroContext } from '@spyria/db/zero-queries'
import type { MemberId, WorkspaceId } from '@spyria/kernel'
import { auditCsvHeader, auditCsvLinesOf, auditCsvPageSize, auditFilterFrom, auditPageSize } from '../domain/audit.ts'
import { spendFilterFrom } from '../domain/spend.ts'
import { createPostgresAuditTransactor } from '../integrations/postgres-audit-log.ts'
import { createPostgresBudgetTransactor } from '../integrations/postgres-budgets.ts'
import { createPostgresSpendTransactor } from '../integrations/postgres-spend.ts'
import { readAuditExportPage, readAuditPage, readAuditRetention, setAuditRetention } from '../operations/audit-log.ts'
import { findUsedUpBudget, readBudgets, readOwnBudget, setRoleBudget } from '../operations/budgets.ts'
import { readOwnSpend, readOwnSpendTrend, readWorkspaceSpend, readWorkspaceSpendTrend } from '../operations/spend.ts'

type Query = Readonly<Record<string, string | undefined>>

const dependenciesOf = (transact: Transact, context: ZeroContext) => ({
  transactor: createPostgresAuditTransactor(transact, context.workspaceId, context.billing),
})

export const auditPageFromRequest = (transact: Transact, context: ZeroContext, query: Query) =>
  readAuditPage(dependenciesOf(transact, context), {
    memberId: context.userId,
    filter: auditFilterFrom(query),
    limit: auditPageSize,
    now: new Date(),
  })

export const auditCsvFromRequest = async (transact: Transact, context: ZeroContext, query: Query) => {
  const readPage = (cursor: string | null) =>
    readAuditExportPage(dependenciesOf(transact, context), {
      memberId: context.userId,
      filter: auditFilterFrom({ ...query, cursor: cursor ?? undefined }),
      limit: auditCsvPageSize,
      now: new Date(),
    })
  let page: Awaited<ReturnType<typeof readPage>> | null = await readPage(query.cursor ?? null)
  let isHeaderSent = false
  return new ReadableStream<string>({
    pull: async (controller) => {
      if (!page) return controller.close()
      controller.enqueue(`${isHeaderSent ? '' : auditCsvHeader}${auditCsvLinesOf(page.entries)}`)
      isHeaderSent = true
      page = page.nextCursor ? await readPage(page.nextCursor) : null
    },
  })
}

export const auditRetentionFromRequest = async (transact: Transact, context: ZeroContext, body?: unknown) => ({
  retentionDays:
    body === undefined
      ? await readAuditRetention(dependenciesOf(transact, context), { memberId: context.userId })
      : await setAuditRetention(dependenciesOf(transact, context), {
          memberId: context.userId,
          retentionDays: (body as { retentionDays?: unknown } | null)?.retentionDays,
        }),
})

const spendRequestOf = (transact: Transact, context: ZeroContext, query: Query) =>
  [
    { transactor: createPostgresSpendTransactor(transact, context.workspaceId) },
    { memberId: context.userId, filter: spendFilterFrom(query, new Date()) },
  ] as const

export const workspaceSpendFromRequest = (transact: Transact, context: ZeroContext, query: Query) =>
  readWorkspaceSpend(...spendRequestOf(transact, context, query))

export const ownSpendFromRequest = (transact: Transact, context: ZeroContext, query: Query) =>
  readOwnSpend(...spendRequestOf(transact, context, query))

export const workspaceSpendTrendFromRequest = (transact: Transact, context: ZeroContext, query: Query) =>
  readWorkspaceSpendTrend(...spendRequestOf(transact, context, query))

export const ownSpendTrendFromRequest = (transact: Transact, context: ZeroContext, query: Query) =>
  readOwnSpendTrend(...spendRequestOf(transact, context, query))

const budgetDependenciesOf = (transact: Transact, workspaceId: WorkspaceId) => ({
  transactor: createPostgresBudgetTransactor(transact, workspaceId),
})

export const budgetsFromRequest = (transact: Transact, context: ZeroContext, body?: unknown) =>
  body === undefined
    ? readBudgets(budgetDependenciesOf(transact, context.workspaceId), { memberId: context.userId, now: new Date() })
    : setRoleBudget(budgetDependenciesOf(transact, context.workspaceId), {
        memberId: context.userId,
        budget: body,
        now: new Date(),
      })

export const ownBudgetFromRequest = (transact: Transact, context: ZeroContext) =>
  readOwnBudget(budgetDependenciesOf(transact, context.workspaceId), { memberId: context.userId, now: new Date() })

export const createBudgetGuard = (transact: Transact) => (workspaceId: WorkspaceId, memberId: MemberId) =>
  findUsedUpBudget(budgetDependenciesOf(transact, workspaceId), { memberId, now: new Date() })
