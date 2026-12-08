import { expect, test } from 'bun:test'
import type { ChatId, WorkspaceId } from '@spyria/kernel'
import { createHttpChatCommands } from './http-chats.ts'

const workspaceId = 'workspace-1' as WorkspaceId
const commandsAnswering = (...statuses: number[]) => {
  const reads: string[] = []
  const getAsMember = async (_workspaceId: WorkspaceId, path: string) => {
    reads.push(path)
    const status = statuses[Math.min(reads.length, statuses.length) - 1] ?? 200
    return status === 200
      ? new Response('image bytes')
      : Response.json({ message: status === 404 ? 'Not found' : 'Not allowed' }, { status })
  }
  return {
    reads,
    commands: createHttpChatCommands(
      async () => new Response(),
      getAsMember,
      () => 'session-token',
    ),
  }
}

test('an attachment of a message the server has not stored yet is read again until it is', async () => {
  const { reads, commands } = commandsAnswering(404, 404, 200)
  const blob = await commands.readMedia({ workspaceId, path: '/api/chats/chat-1/attachments/attachment-1' })
  expect(await blob.text()).toBe('image bytes')
  expect(reads).toHaveLength(3)
})

test('a runtime image that is not found fails at once, since only an attachment may not be stored yet', async () => {
  const { reads, commands } = commandsAnswering(404)
  const failure = await commands
    .readMedia({ workspaceId, path: '/api/chats/chat-1/media?path=screenshot.png' })
    .catch((error: Error) => error.message)
  expect(failure).toBe('Not found')
  expect(reads).toHaveLength(1)
})

test('a refused media read fails at once with the server message', async () => {
  const { reads, commands } = commandsAnswering(403)
  const failure = await commands
    .readMedia({ workspaceId, path: '/api/chats/chat-1/attachments/attachment-1' })
    .catch((error: Error) => error.message)
  expect(failure).toBe('Not allowed')
  expect(reads).toHaveLength(1)
})

test('a read that meets the proxy page of a restarting server fails with a plain sentence', async () => {
  const commands = createHttpChatCommands(
    async () => new Response('<html>503 Service Temporarily Unavailable</html>', { status: 503 }),
    async () => new Response('<html>502 Bad Gateway</html>', { status: 502 }),
    () => 'session-token',
  )
  const readFailure = await commands
    .readWorkspace({ workspaceId, chatId: 'chat-1' as ChatId, read: 'tree', path: '.' })
    .catch((error: Error) => error.message)
  const wakeFailure = await commands
    .wakeWorkspace({ workspaceId, chatId: 'chat-1' as ChatId })
    .catch((error: Error) => error.message)
  expect([readFailure, wakeFailure]).toEqual([
    'Spyria is briefly unavailable, probably restarting. Try again in a moment.',
    'Spyria is briefly unavailable, probably restarting. Try again in a moment.',
  ])
})
