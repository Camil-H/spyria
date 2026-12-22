import type { BillingTransactor } from '../contracts/billing-ledger.ts'
import type { Billing } from '../domain/billing.ts'
import type { RuntimeMonth } from '../domain/runtime-hours.ts'
import { readRuntimeMonth } from './read-runtime-month.ts'

const usedUpReasonOf = (month: RuntimeMonth | null) => {
  if (month?.isTrial) return 'trial' as const
  return month?.isExtraPaused ? ('unpaid' as const) : ('limit' as const)
}

export const readUsedUpHostSizes = (
  { transactor }: { transactor: BillingTransactor },
  { billing, now }: { billing: Billing; now: Date },
) =>
  transactor.run(async (ledger) => {
    if (billing === 'off') return { sizes: [], reason: 'limit' as const }
    const month = await readRuntimeMonth(ledger, await ledger.readPlan(), now)
    return { sizes: month?.usedUpSizes ?? [], reason: usedUpReasonOf(month) }
  })
