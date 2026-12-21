import type { BillingTransactor } from '../contracts/billing-ledger.ts'
import type { WorkspaceHosts } from '../contracts/workspace-hosts.ts'
import { keptHostsDays } from '../domain/plans.ts'

type Dependencies = { transactor: BillingTransactor; hosts: WorkspaceHosts }

const dayMilliseconds = 24 * 60 * 60 * 1000

export const stopStarterHosts = ({ transactor, hosts }: Dependencies) =>
  transactor.run(async (ledger) => {
    const plan = await ledger.lockPlan()
    if (plan?.plan === 'starter' && plan.fellToStarterAt) await hosts.stopCreated()
  })

export const removeKeptHosts = ({ transactor, hosts }: Dependencies, { now }: { now: Date }) =>
  transactor.run(async (ledger) => {
    const plan = await ledger.lockPlan()
    const keptSince = plan?.plan === 'starter' ? plan.fellToStarterAt : null
    if (!keptSince) return
    const removalAt = new Date(keptSince.getTime() + keptHostsDays * dayMilliseconds)
    if (now < removalAt) await ledger.removeKeptHostsAt(removalAt)
    else await hosts.removeCreated()
  })
