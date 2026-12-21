import { expect, test } from 'bun:test'
import { createBillingJobs } from '@spyria/billing/server'
import { jobTypesOfDeletedWorkspaces, jobTypesOfSuspendedWorkspaces } from '@spyria/db/server-writes'
import { createProfileJobs } from '@spyria/profile/server'
import { createRuntimeJobs } from '@spyria/runtime/server'
import { createWorkspaceJobs } from '@spyria/workspace/server'

test('every job a deleted or suspended workspace still runs is a job some context handles', () => {
  const handledJobTypes = Object.keys({
    ...createRuntimeJobs({} as never),
    ...createProfileJobs({} as never),
    ...createWorkspaceJobs({ cleanupPollMilliseconds: 1, failedCleanupRetryMilliseconds: 1 }),
    ...createBillingJobs({ hostsOf: () => ({}) as never }),
  })
  expect(
    [...jobTypesOfDeletedWorkspaces, ...jobTypesOfSuspendedWorkspaces].filter(
      (type) => !handledJobTypes.includes(type),
    ),
  ).toEqual([])
})
