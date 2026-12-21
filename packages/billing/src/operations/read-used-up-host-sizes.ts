import type { BillingTransactor } from '../contracts/billing-ledger.ts'
import type { Billing } from '../domain/billing.ts'
import { readRuntimeMonth } from './read-runtime-month.ts'

export const readUsedUpHostSizes = (
  { transactor }: { transactor: BillingTransactor },
  { billing, now }: { billing: Billing; now: Date },
) =>
  transactor.run(async (ledger) => {
    if (billing === 'off') return { sizes: [], isTrial: false }
    const month = await readRuntimeMonth(ledger, await ledger.readPlan(), now)
    return { sizes: month?.usedUpSizes ?? [], isTrial: month?.isTrial ?? false }
  })
