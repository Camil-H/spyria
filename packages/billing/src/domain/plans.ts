import { dayMilliseconds } from '@spyria/kernel'
import type { Billing } from './billing.ts'
import { PlanNotValid } from './errors.ts'

const workspacePlanNames = ['starter', 'team', 'enterprise'] as const
export type WorkspacePlanName = (typeof workspacePlanNames)[number]
export const hostSizes = ['small', 'medium', 'large'] as const
export type HostSize = (typeof hostSizes)[number]
export type IncludedRuntimeHours = Readonly<Record<HostSize, number>>
export type WorkspacePlan = { plan: WorkspacePlanName; includedRuntimeHours: IncludedRuntimeHours | null }

const mostIncludedHours = 1_000_000

const planNameOf = (value: unknown) => {
  const name = workspacePlanNames.find((known) => known === value)
  if (!name) throw new PlanNotValid(`The plan is one of ${workspacePlanNames.join(', ')}`)
  return name
}

const isHourCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= mostIncludedHours

const includedRuntimeHoursOf = (value: unknown): IncludedRuntimeHours => {
  const given = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
  const sizesGiven = Object.keys(given)
  const isComplete = sizesGiven.length === hostSizes.length && hostSizes.every((size) => isHourCount(given[size]))
  if (!isComplete)
    throw new PlanNotValid(
      `The included runtime hours are a whole number from 0 to ${mostIncludedHours} for each of ${hostSizes.join(', ')}`,
    )
  return { small: given.small as number, medium: given.medium as number, large: given.large as number }
}

export const workspacePlanFrom = (value: unknown): WorkspacePlan => {
  const { plan, includedRuntimeHours } = (typeof value === 'object' && value !== null ? value : {}) as Record<
    string,
    unknown
  >
  const name = planNameOf(plan)
  if (includedRuntimeHours === undefined || includedRuntimeHours === null)
    return { plan: name, includedRuntimeHours: null }
  if (name !== 'enterprise')
    throw new PlanNotValid('Only Enterprise takes included runtime hours: Team has the hours its plan includes')
  return { plan: name, includedRuntimeHours: includedRuntimeHoursOf(includedRuntimeHours) }
}

export type WorkspaceOrigin = 'setup-link' | 'workspace-link' | 'self-serve'

export const startingPlanOf = (billing: Billing, origin: WorkspaceOrigin): WorkspacePlan | undefined => {
  if (billing !== 'stripe') return undefined
  return { plan: origin === 'setup-link' ? 'enterprise' : 'starter', includedRuntimeHours: null }
}
const keptHostsDays = 30

export const keptHostsRemovalAtOf = (keptSince: Date) => new Date(keptSince.getTime() + keptHostsDays * dayMilliseconds)
