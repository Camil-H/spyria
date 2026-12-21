import { DomainError, errorKind } from '@spyria/kernel'

class BillingError extends DomainError {}

export const PlanNotValid = errorKind('plan_not_valid', (reason: string) => reason, BillingError)
