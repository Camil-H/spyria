import type { Flags } from './flags.ts'
import { type Fetcher, type OperatorSettings, requestOperator } from './operator-api.ts'
import type { IncludedRuntimeHours } from './plan-description.ts'
import { workspaceOf, workspacePathOf } from './workspaces.ts'

const planNames = ['starter', 'team', 'enterprise'] as const
type PlanName = (typeof planNames)[number]
export type WorkspacePlanRequest = {
  workspaceId: string
  plan: PlanName
  includedRuntimeHours: IncludedRuntimeHours | null
}

const usage =
  'spyria workspace-plan takes the id of one workspace, as spyria workspaces lists it, and starter, team or enterprise'
const hoursUsage =
  '--runtime-hours takes the hours included each month for small, medium and large hosts, as whole numbers: for example --runtime-hours 400,100,20'

const includedRuntimeHoursOf = (given: string): IncludedRuntimeHours => {
  const hours = given.split(',').map((part) => part.trim())
  if (hours.length !== 3 || hours.some((part) => !/^\d+$/.test(part))) throw new Error(hoursUsage)
  const [small, medium, large] = hours.map(Number) as [number, number, number]
  return { small, medium, large }
}

export const workspacePlanRequestOf = ({ positionals, values, switches }: Flags): WorkspacePlanRequest => {
  const [, workspaceId, plan, ...rest] = positionals
  const planName = planNames.find((known) => known === plan)
  if (!workspaceId || !planName || rest.length > 0) throw new Error(usage)
  if (switches.has('runtime-hours')) throw new Error(hoursUsage)
  const hours = values['runtime-hours']
  if (hours !== undefined && planName !== 'enterprise')
    throw new Error('--runtime-hours is for enterprise only: Team includes the hours of each size this Spyria sets')
  return {
    workspaceId,
    plan: planName,
    includedRuntimeHours: hours === undefined ? null : includedRuntimeHoursOf(hours),
  }
}

export const setWorkspacePlan = async (
  settings: OperatorSettings,
  { workspaceId, plan, includedRuntimeHours }: WorkspacePlanRequest,
  fetcher: Fetcher = fetch,
) => {
  const { name, isBeingRemoved } = await workspaceOf(settings, workspaceId, fetcher)
  const beingRemoved = new Error(`${name} is being removed, so its plan cannot change`)
  if (isBeingRemoved) throw beingRemoved
  const response = await requestOperator(
    settings,
    {
      method: 'POST',
      path: `${workspacePathOf(workspaceId)}/plan`,
      body: { name, plan: { plan, includedRuntimeHours } },
    },
    fetcher,
    [400, 409],
  )
  if (response.status === 409) {
    const { error, message } = (await response.json()) as { error?: string; message?: string }
    throw error === 'subscription_still_live' && message ? new Error(message) : beingRemoved
  }
  if (response.status === 400) throw new Error(((await response.json()) as { message?: string }).message ?? usage)
  return { name }
}
