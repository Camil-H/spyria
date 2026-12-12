import { expect, test } from 'bun:test'
import { runtimeHostId, workspaceId } from '@spyria/kernel'
import type { SandboxProvider } from '../contracts/sandbox-provider.ts'
import type { RuntimeTransactor } from '../contracts/transactor.ts'
import { discardUnknownRuntimes } from './discard-unknown-runtimes.ts'

const claimedWarmId = 'runtime-claimed'
const strayId = 'runtime-stray'

const hostWhereAWarmRuntimeIsClaimedDuringTheDiscard = () => {
  const warmIds = new Set([claimedWarmId])
  const runtimeIds = new Set<string>()
  let reads = 0
  const claimAfterFirstRead = () => {
    reads += 1
    if (reads !== 1) return
    warmIds.delete(claimedWarmId)
    runtimeIds.add(claimedWarmId)
  }
  const transactor = {
    run: async (work: (unitOfWork: unknown) => unknown) =>
      work({
        warmRuntimes: {
          findByIds: async (_: unknown, ids: string[]) => {
            const found = ids.filter((id) => warmIds.has(id)).map((id) => ({ id }))
            claimAfterFirstRead()
            return found
          },
        },
        runtimes: {
          findByIds: async (_: unknown, ids: string[]) => {
            const found = ids.filter((id) => runtimeIds.has(id)).map((id) => ({ id, state: 'running' }))
            claimAfterFirstRead()
            return found
          },
        },
      }),
  } as unknown as RuntimeTransactor
  const removed: string[] = []
  const provider = {
    runtimeIdsOn: async () => [claimedWarmId, strayId],
    remove: async ({ runtimeId }: { runtimeId: string }) => {
      removed.push(runtimeId)
    },
  } as unknown as SandboxProvider
  return { transactor, provider, removed }
}

test('a warm runtime claimed by a chat while the hello discard reads its rows is kept, and only the container Spyria knows nothing of is removed', async () => {
  const { transactor, provider, removed } = hostWhereAWarmRuntimeIsClaimedDuringTheDiscard()
  await discardUnknownRuntimes(
    { transactor, provider },
    { workspaceId: workspaceId('acme'), hostId: runtimeHostId('host-1') },
  )
  expect(removed).toEqual([strayId])
})
