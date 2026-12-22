import type { BillingTransactor, RuntimeReport } from '../contracts/billing-ledger.ts'
import type { BillingProvider } from '../contracts/billing-provider.ts'
import { meterStampOf } from '../domain/runtime-hours.ts'

export type RuntimeReportSend =
  | Readonly<{ outcome: 'none' }>
  | Readonly<{ outcome: 'sent'; report: RuntimeReport }>
  | Readonly<{ outcome: 'refused'; report: RuntimeReport; error: unknown }>

export const sendNextRuntimeReport = (
  { transactor, provider }: { transactor: BillingTransactor; provider: BillingProvider },
  { now, after }: { now: Date; after?: RuntimeReport },
) =>
  transactor.run(async (ledger): Promise<RuntimeReportSend> => {
    const report = await ledger.nextUnsentRuntimeReport(after)
    const customerId = await ledger.customerId()
    if (!report || !customerId) return { outcome: 'none' }
    const usage = {
      customerId,
      size: report.size,
      seconds: report.seconds,
      at: meterStampOf(report.day, now),
      identifier: `runtime-usage-${(await ledger.workspace()).id}-${report.day.toISOString().slice(0, 10)}-${report.size}`,
    }
    try {
      await provider.reportRuntimeUsage(usage)
    } catch (error) {
      return { outcome: 'refused', report, error }
    }
    await ledger.markRuntimeReportSent(report, now)
    return { outcome: 'sent', report }
  })
