import type { BillingTransactor } from '../contracts/billing-ledger.ts'
import type { BillingProvider } from '../contracts/billing-provider.ts'
import { meterStampOf } from '../domain/runtime-hours.ts'

export const sendNextRuntimeReport = (
  { transactor, provider }: { transactor: BillingTransactor; provider: BillingProvider },
  { now }: { now: Date },
) =>
  transactor.run(async (ledger) => {
    const report = await ledger.nextUnsentRuntimeReport()
    const customerId = await ledger.customerId()
    if (!report || !customerId) return 'none' as const
    await provider.reportRuntimeUsage({
      customerId,
      size: report.size,
      seconds: report.seconds,
      at: meterStampOf(report.day, now),
      identifier: `runtime-usage-${(await ledger.workspace()).id}-${report.day.toISOString().slice(0, 10)}-${report.size}`,
    })
    await ledger.markRuntimeReportSent(report, now)
    return 'sent' as const
  })
