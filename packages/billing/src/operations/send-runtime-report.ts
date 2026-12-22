import type { BillingTransactor, RuntimeReport } from '../contracts/billing-ledger.ts'
import type { BillingProvider } from '../contracts/billing-provider.ts'
import { MeterEventRefused } from '../domain/errors.ts'
import { meterResendMilliseconds, meterStampOf } from '../domain/runtime-hours.ts'

export type RuntimeReportSend =
  | Readonly<{ outcome: 'none' }>
  | Readonly<{ outcome: 'sent'; report: RuntimeReport }>
  | Readonly<{ outcome: 'refused'; report: RuntimeReport; error: unknown }>

export const sendNextRuntimeReport = async (
  { transactor, provider }: { transactor: BillingTransactor; provider: BillingProvider },
  { now, after }: { now: Date; after?: RuntimeReport },
): Promise<RuntimeReportSend> => {
  const attempted = await transactor.run(async (ledger) => {
    const attemptedSince = new Date(now.getTime() - meterResendMilliseconds)
    const report = await ledger.nextUnsentRuntimeReport({ after, attemptedSince })
    const customerId = await ledger.customerId()
    if (!report || !customerId) return undefined
    const { isFirstAttempt } = await ledger.markRuntimeReportAttempted(report, now)
    const day = report.day.toISOString().slice(0, 10)
    const usage = {
      customerId,
      size: report.size,
      seconds: report.seconds,
      at: meterStampOf(report.day, now),
      identifier: `runtime-usage-${(await ledger.workspace()).id}-${day}-${report.size}`,
    }
    return { report, usage, isFirstAttempt }
  })
  if (!attempted) return { outcome: 'none' }
  const { report, usage, isFirstAttempt } = attempted
  try {
    await provider.reportRuntimeUsage(usage)
  } catch (error) {
    if (isFirstAttempt && error instanceof MeterEventRefused)
      await transactor.run((ledger) => ledger.clearRuntimeReportAttempt(report))
    return { outcome: 'refused', report, error }
  }
  await transactor.run((ledger) => ledger.markRuntimeReportSent(report, now))
  return { outcome: 'sent', report }
}
