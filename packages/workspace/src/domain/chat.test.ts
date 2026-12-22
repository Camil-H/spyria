import { expect, test } from 'bun:test'
import { chatId, memberId } from '@spyria/kernel'
import { archivedChat, type Chat, devChat, startRuntimeChat } from './chat.ts'
import { BranchNotUsable, SourceChatArchived } from './errors.ts'
import { Name } from './name.ts'
import { acme, chatInAcme } from './testing.ts'

const runtimeFields = {
  id: chatId('new'),
  name: Name('From message'),
  ownerId: memberId('bob'),
}

test('startRuntimeChat creates a runtime chat in the source workspace, linked to the source', () => {
  const channel: Chat = {
    ...chatInAcme,
    type: 'channel',
    visibility: 'public',
    model: null,
    reasoningEffort: null,
    gitBranch: null,
  }
  expect(startRuntimeChat(channel, runtimeFields, null)).toEqual({
    ...runtimeFields,
    model: null,
    reasoningEffort: null,
    workspaceId: acme,
    type: 'runtime',
    visibility: 'private',
    mode: null,
    gitBranch: null,
    repository: null,
    baseBranch: null,
    originChatId: channel.id,
    archived: false,
  })
})

test('devChat stores the repository, the base branch and the working branch of a dev chat', () => {
  expect(
    devChat({ ...chatInAcme, id: chatId('7f3e9a21-0000'), name: Name('Fix totals') }, 'acme/app', 'main'),
  ).toMatchObject({
    mode: 'dev',
    repository: 'acme/app',
    baseBranch: 'main',
    gitBranch: 'spyria/fix-totals-7f3e9a',
  })
})

test('startRuntimeChat continues a dev chat on its repository and base, on the branch chosen for it, else on a new branch named after the new chat, whoever starts it', () => {
  const source: Chat = {
    ...devChat({ ...chatInAcme, id: chatId('7f3e9a21-0000'), name: Name('Fix totals') }, 'acme/app', 'main'),
    ownerId: memberId('alice'),
  }
  const continued = { mode: 'dev', repository: 'acme/app', baseBranch: 'main', originChatId: source.id }
  const fork = { id: chatId('0b1c2d3e-0000'), name: Name('Fix totals (fork)') }
  for (const ownerId of [memberId('alice'), memberId('bob')]) {
    expect(startRuntimeChat(source, { ...fork, ownerId }, 'spyria/fix-totals-7f3e9a')).toMatchObject({
      ...continued,
      gitBranch: 'spyria/fix-totals-7f3e9a',
    })
    expect(startRuntimeChat(source, { ...fork, ownerId }, 'release/2.1')).toMatchObject({
      ...continued,
      gitBranch: 'release/2.1',
    })
    expect(startRuntimeChat(source, { ...fork, ownerId }, null)).toMatchObject({
      ...continued,
      gitBranch: 'spyria/fix-totals-fork-0b1c2d',
    })
  }
})

test('startRuntimeChat refuses a chosen branch that is the base branch, is not a valid branch name, or is given for a chat without a repository', () => {
  const source = devChat({ ...chatInAcme, id: chatId('7f3e9a21-0000'), name: Name('Fix totals') }, 'acme/app', 'main')
  for (const branch of [
    'main',
    '-x',
    '--upload-pack=touch',
    'a..b',
    'a b',
    'feature/',
    'feature.lock',
    'a//b',
    'x'.repeat(256),
  ])
    expect(() => startRuntimeChat(source, runtimeFields, branch)).toThrow(new BranchNotUsable(branch))
  expect(() => startRuntimeChat(chatInAcme, runtimeFields, 'release')).toThrow(new BranchNotUsable('release'))
})

test('startRuntimeChat rejects an archived source', () => {
  expect(() => startRuntimeChat(archivedChat(chatInAcme), runtimeFields, null)).toThrow(SourceChatArchived)
})
