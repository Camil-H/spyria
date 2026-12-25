import { expect, test } from 'bun:test'
import { chatId, memberId } from '@spyria/kernel'
import { archivedChat, type Chat, devChat, startRuntimeChat } from './chat.ts'
import {
  BaseBranchNotWorkable,
  BranchChoiceConflict,
  BranchNeedsRepository,
  InvalidBranchName,
  SourceChatArchived,
} from './errors.ts'
import { Name } from './name.ts'
import { acme, chatInAcme } from './testing.ts'

const runtimeFields = {
  id: chatId('new'),
  name: Name('From message'),
  ownerId: memberId('bob'),
}
const newBranch = { workingBranch: null, startBranch: null }
const onBranch = (workingBranch: string) => ({ workingBranch, startBranch: null })
const fromBranch = (startBranch: string) => ({ workingBranch: null, startBranch })

test('startRuntimeChat creates a runtime chat in the source workspace, linked to the source', () => {
  const channel: Chat = {
    ...chatInAcme,
    type: 'channel',
    visibility: 'public',
    model: null,
    reasoningEffort: null,
    gitBranch: null,
  }
  expect(startRuntimeChat(channel, runtimeFields, newBranch)).toEqual({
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
    startBranch: null,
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
    expect(startRuntimeChat(source, { ...fork, ownerId }, onBranch('spyria/fix-totals-7f3e9a'))).toMatchObject({
      ...continued,
      gitBranch: 'spyria/fix-totals-7f3e9a',
    })
    expect(startRuntimeChat(source, { ...fork, ownerId }, onBranch('release/2.1'))).toMatchObject({
      ...continued,
      gitBranch: 'release/2.1',
    })
    expect(startRuntimeChat(source, { ...fork, ownerId }, newBranch)).toMatchObject({
      ...continued,
      gitBranch: 'spyria/fix-totals-fork-0b1c2d',
    })
  }
})

test('startRuntimeChat takes any branch name git accepts, and says why it refuses the base branch, an invalid name or a chat without a repository', () => {
  const source = devChat({ ...chatInAcme, id: chatId('7f3e9a21-0000'), name: Name('Fix totals') }, 'acme/app', 'main')
  for (const branch of ['dependabot/npm_and_yarn/@types/node-20.1.0', 'fix+tests', 'issue#12', 'café', 'release/2.1'])
    expect(startRuntimeChat(source, runtimeFields, onBranch(branch))).toMatchObject({ gitBranch: branch })
  for (const branch of [
    '',
    '-x',
    '--upload-pack=touch',
    '.hidden',
    '/leading',
    'a..b',
    'a b',
    'a~1',
    'a^',
    'a:b',
    'a?',
    'a*',
    'a[b',
    'a\\b',
    'a\u0007b',
    'a@{1}',
    '@',
    'feature/',
    'feature.',
    'feature.lock',
    'feature.lock/x',
    'a//b',
    'a/.b',
    'x'.repeat(256),
  ])
    expect(() => startRuntimeChat(source, runtimeFields, onBranch(branch))).toThrow(new InvalidBranchName(branch))
  expect(() => startRuntimeChat(source, runtimeFields, onBranch('main'))).toThrow(new BaseBranchNotWorkable('main'))
  expect(() => startRuntimeChat(chatInAcme, runtimeFields, onBranch('release'))).toThrow(new BranchNeedsRepository())
})

test('startRuntimeChat rejects an archived source', () => {
  expect(() => startRuntimeChat(archivedChat(chatInAcme), runtimeFields, newBranch)).toThrow(SourceChatArchived)
})

test('startRuntimeChat starts the new branch of a dev chat fork from the branch chosen for it, the base branch included, and refuses a start branch it cannot use', () => {
  const source = devChat({ ...chatInAcme, id: chatId('7f3e9a21-0000'), name: Name('Fix totals') }, 'acme/app', 'main')
  const fork = { ...runtimeFields, id: chatId('0b1c2d3e-0000'), name: Name('Fix totals (fork)') }
  for (const startBranch of ['main', 'spyria/fix-totals-7f3e9a', 'release/2.1'])
    expect(startRuntimeChat(source, fork, fromBranch(startBranch))).toMatchObject({
      gitBranch: 'spyria/fix-totals-fork-0b1c2d',
      baseBranch: 'main',
      startBranch,
    })
  expect(startRuntimeChat(source, fork, newBranch)).toMatchObject({ startBranch: null })
  expect(startRuntimeChat(source, fork, onBranch('release/2.1'))).toMatchObject({ startBranch: null })
  expect(() => startRuntimeChat(source, fork, fromBranch('a..b'))).toThrow(new InvalidBranchName('a..b'))
  expect(() => startRuntimeChat(chatInAcme, fork, fromBranch('main'))).toThrow(new BranchNeedsRepository())
  expect(() => startRuntimeChat(source, fork, { workingBranch: 'release/2.1', startBranch: 'main' })).toThrow(
    new BranchChoiceConflict(),
  )
})
