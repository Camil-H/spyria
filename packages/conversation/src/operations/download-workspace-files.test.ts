import { expect, test } from 'bun:test'
import { type ChatId, chatId, type MemberId, memberId, type WorkspaceId } from '@spyria/kernel'
import { WorkspaceDownloadsBusy, WorkspaceFileUnavailable } from '../domain/errors.ts'
import { downloadChunkBytes, secretOverlapBytes } from '../domain/workspace-downloads.ts'
import { downloadWorkspaceFiles } from './read-workspace.ts'

const chat = { workspaceId: 'acme' as WorkspaceId, chatId: chatId('brand-chat') as ChatId }
const member = memberId('alice') as MemberId
const fileBytes = Buffer.from(Array.from({ length: downloadChunkBytes + 10 }, (_, index) => index % 251))

const runtimeServing = (prepared: object, { failingChunk }: { failingChunk?: number } = {}) => {
  const reads: { start: number; end: number }[] = []
  const forgotten: string[] = []
  const agentClient = {
    prepareDownload: async () => prepared,
    readDownloadChunk: async (_endpoint: unknown, _token: string, range: { start: number; end: number }) => {
      reads.push({ start: range.start, end: range.end })
      if (reads.length === failingChunk) return undefined
      return new Uint8Array(fileBytes.subarray(range.start, range.end))
    },
    forgetDownload: async (_endpoint: unknown, token: string) => {
      forgotten.push(token)
    },
  }
  const chats = {
    permissions: async () => ['chat.read'],
    get: async () => ({ type: 'runtime', name: 'Brand refresh', repository: null }),
  }
  const dependencies = {
    transactor: { run: (work: (unitOfWork: { chats: typeof chats }) => unknown) => work({ chats }) },
    runtimes: { endpointOf: async () => ({ apiKey: 'key', conversationId: null }) },
    agentClient,
  } as unknown as Parameters<typeof downloadWorkspaceFiles>[0]
  return { dependencies, reads, forgotten }
}

const prepared = { token: 'token-1', name: 'hero.psd', size: fileBytes.length }

test('a file streams whole, each piece after the first read again from a little before it over the same span, with that overlap dropped', async () => {
  const { dependencies, reads, forgotten } = runtimeServing(prepared)
  const download = await downloadWorkspaceFiles(dependencies, { chat, memberId: member, path: 'brand/hero.psd' })
  expect(download).toMatchObject({ name: 'hero.psd', size: fileBytes.length })
  expect(Buffer.from(await Bun.readableStreamToArrayBuffer(download.body))).toEqual(fileBytes)
  expect(reads).toEqual([
    { start: 0, end: downloadChunkBytes },
    { start: downloadChunkBytes - secretOverlapBytes, end: 2 * downloadChunkBytes },
  ])
  expect(forgotten).toEqual([])
})

test('a download the browser cancels, or whose piece fails, is forgotten in the runtime at once', async () => {
  const cancelled = runtimeServing(prepared)
  const download = await downloadWorkspaceFiles(cancelled.dependencies, { chat, memberId: member, path: 'brand' })
  const reader = download.body.getReader()
  await reader.read()
  await reader.cancel()
  expect(cancelled.forgotten).toEqual(['token-1'])

  const failing = runtimeServing(prepared, { failingChunk: 2 })
  const cut = await downloadWorkspaceFiles(failing.dependencies, { chat, memberId: member, path: 'brand' })
  const error = await Promise.resolve(cut.body)
    .then(Bun.readableStreamToArrayBuffer)
    .then(
      () => undefined,
      (thrown: unknown) => thrown,
    )
  expect(error).toBeInstanceOf(WorkspaceFileUnavailable)
  expect(failing.forgotten).toEqual(['token-1'])
})

test('a folder refused while other folders are being downloaded says to try again later', async () => {
  const { dependencies } = runtimeServing({ failure: 'busy' })
  const error = await downloadWorkspaceFiles(dependencies, { chat, memberId: member, path: 'brand' }).then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  expect(error).toBeInstanceOf(WorkspaceDownloadsBusy)
})
