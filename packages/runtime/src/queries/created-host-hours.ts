import type { Transaction } from '@rocicorp/zero'
import { createdHostHoursOf } from '@spyria/db/server-writes'
import type { WorkspaceId } from '@spyria/kernel'
import { type CreatedHostHours, machineSizes, monthStartOf } from '../domain/created-host.ts'

export const createdHostHoursThisMonth = async (
  tx: Transaction,
  workspaceId: WorkspaceId,
  now: number,
): Promise<CreatedHostHours> => {
  const rows = await createdHostHoursOf(tx, workspaceId, new Date(monthStartOf(now)), new Date(now))
  return machineSizes.flatMap((size) => {
    const hours = rows.filter((row) => row.size === size).reduce((total, row) => total + row.hours, 0)
    return hours > 0 ? [{ size, hours }] : []
  })
}
