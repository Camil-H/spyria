import { DomainError, errorKind } from '@spyria/kernel'

class BillingError extends DomainError {}

export const PlanNotValid = errorKind('plan_not_valid', (reason: string) => reason, BillingError)
export const FreeWorkspaceAlreadyCreated = errorKind(
  'free_workspace_already_created',
  () =>
    'This address already created a workspace on the free plan. Once that workspace is on Team, or has been erased, this address can create another.',
  BillingError,
)
