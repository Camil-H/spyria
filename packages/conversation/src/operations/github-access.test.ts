import { expect, test } from 'bun:test'
import { chatId, memberId, workspaceId } from '@spyria/kernel'
import type { UnitOfWork } from '../contracts/transactor.ts'
import { githubRefusalOf, readGitHubToolsInChat } from './github-access.ts'

const bob = memberId('bob')
const devChat = chatId('chat-dev')

const unitOfWorkWhere = ({ repository, mayUseRepository }: { repository: string; mayUseRepository: boolean }) =>
  ({
    chats: {
      get: async () => ({ type: 'runtime', isOwnerRemoved: false, repository, baseBranch: 'main' }),
      permissions: async () => ['chat.read', 'chat.post'],
    },
    members: {
      displayNameOf: async () => 'Bob',
      mayUseRepository: async () => mayUseRepository,
    },
    toolCalls: {
      githubAccessOf: async () => ({
        holder: { memberId: bob, roleId: 'member' },
        accessRows: [],
        approvals: undefined,
      }),
    },
  }) as unknown as UnitOfWork

const toolsOf = (unitOfWork: UnitOfWork) =>
  readGitHubToolsInChat(
    { transactor: { run: async (work) => work(unitOfWork) } },
    { chat: { workspaceId: workspaceId('acme'), chatId: devChat }, memberId: bob },
  )

test.each(['fetch_branch', 'push_branch', 'read_issue'])(
  "a GitHub tool call is refused, naming the repository, once the prompter's role may no longer use the chat's repository: %s",
  async (tool) => {
    const revoked = unitOfWorkWhere({ repository: 'acme/app', mayUseRepository: false })
    expect(await githubRefusalOf(revoked, devChat, bob, tool)).toBe(
      'The role of the member who prompted may not use acme/app',
    )
    expect(
      await githubRefusalOf(unitOfWorkWhere({ repository: 'acme/app', mayUseRepository: true }), devChat, bob, tool),
    ).toBeUndefined()
  },
)

test("a member whose role may not use the chat's repository is offered no GitHub tools in it, and gets them back with access", async () => {
  expect(await toolsOf(unitOfWorkWhere({ repository: 'acme/app', mayUseRepository: false }))).toEqual([])
  expect(await toolsOf(unitOfWorkWhere({ repository: 'acme/app', mayUseRepository: true }))).toContain('fetch_branch')
})
