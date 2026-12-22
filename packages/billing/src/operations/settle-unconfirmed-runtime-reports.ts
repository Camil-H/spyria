import type { BillingTransactor } from '../contracts/billing-ledger.ts'
import { meterResendMilliseconds } from '../domain/runtime-hours.ts'

export const settleUnconfirmedRuntimeReports = (
  { transactor }: { transactor: BillingTransactor },
  { now }: { now: Date },
) =>
  transactor.run((ledger) =>
    ledger.settleUnconfirmedRuntimeReports(new Date(now.getTime() - meterResendMilliseconds), now),
  )
