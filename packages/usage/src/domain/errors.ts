import { DomainError, errorKind } from '@spyria/kernel'

class UsageError extends DomainError {}

export const InvalidSpendFilter = errorKind('invalid_spend_filter', () => 'The spend filter is not valid', UsageError)
export const InvalidAuditFilter = errorKind(
  'invalid_audit_filter',
  () => 'The audit log filter is not valid',
  UsageError,
)
export const InvalidRetention = errorKind(
  'invalid_retention',
  () => 'Keep audit records forever or for 1 to 36500 days',
  UsageError,
)
export const InvalidBudget = errorKind(
  'invalid_budget',
  () => 'A budget is an amount above $0 and up to $1,000,000',
  UsageError,
)
export const BudgetRoleNotFound = errorKind(
  'budget_role_not_found',
  () => 'Budgets are set for roles of the workspace',
  UsageError,
)
export const AuditExportNotOnPlan = errorKind(
  'audit_export_not_on_plan',
  () => 'Exporting the audit log is part of the Enterprise plan. Ask the people who run this Spyria to upgrade.',
  UsageError,
)
export const AuditRetentionNotOnPlan = errorKind(
  'audit_retention_not_on_plan',
  () =>
    'Keeping audit records for less time is part of the Enterprise plan: on this plan they can be kept longer, or forever. Ask the people who run this Spyria to upgrade.',
  UsageError,
)
