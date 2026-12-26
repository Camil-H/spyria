import { expect, test } from 'bun:test'
import type { Transaction } from '@rocicorp/zero'
import { DomainError } from '@spyria/kernel'
import {
  caseVariantsOf,
  chatMessagesMaximumLimit,
  likeEscaped,
  queries,
  transactorOver,
  type ZeroContext,
} from './zero-queries.ts'

const transactionOf = (location: string, reason: string) => ({ location, reason }) as Transaction
const runOn = (tx: Transaction, work: () => Promise<unknown>) => transactorOver(tx, {}).run(work)
const probeContext = { userId: 'member-probe', workspaceId: 'workspace-probe' } as ZeroContext
const queryOutcomeWithoutArguments = (name: string, query: { fn: (options: never) => unknown }) => {
  try {
    query.fn({ ctx: probeContext, args: undefined } as never)
    return 'takes no arguments'
  } catch (error) {
    return (error as Error).message.startsWith(`Validation failed for query ${name}`)
      ? 'validates its arguments'
      : String(error)
  }
}
const refused = () => Promise.reject(new DomainError('not_participant', 'This member is not in the chat'))

test('a refusal on a client rebase skips the mutation, so the server answer decides', async () => {
  expect(await runOn(transactionOf('client', 'rebase'), refused)).toBeUndefined()
})

test('a refusal stays an error when optimistic, on the server, or when it is not a domain error', async () => {
  await expect(runOn(transactionOf('client', 'optimistic'), refused)).rejects.toThrow('This member is not in the chat')
  await expect(runOn(transactionOf('server', 'authoritative'), refused)).rejects.toThrow(
    'This member is not in the chat',
  )
  await expect(runOn(transactionOf('client', 'rebase'), () => Promise.reject(new Error('disk full')))).rejects.toThrow(
    'disk full',
  )
})

test('a searched text matches its wildcards and backslashes literally', () => {
  expect(likeEscaped('50% off_now')).toBe('50\\% off\\_now')
  expect(likeEscaped('C:\\temp')).toBe('C:\\\\temp')
  expect(likeEscaped('plain words')).toBe('plain words')
})

test('a searched text with accented letters also tries its title and upper case, which SQLite lower() leaves as they are', () => {
  expect(caseVariantsOf('été indien')).toEqual(['été indien', 'Été Indien', 'ÉTÉ INDIEN'])
  expect(caseVariantsOf('Deploy Notes')).toEqual(['deploy notes'])
})

test('every synced query either takes no arguments or validates them before it builds a query', () => {
  const outcomes = Object.entries(queries).flatMap(([name, query]) =>
    typeof query === 'string' ? [] : [[name, queryOutcomeWithoutArguments(name, query)]],
  )
  expect(
    outcomes.filter(([, outcome]) => outcome !== 'takes no arguments' && outcome !== 'validates its arguments'),
  ).toEqual([])
  expect(outcomes.filter(([, outcome]) => outcome === 'validates its arguments').length).toBeGreaterThan(0)
})

type AstNode = {
  table: string
  where?: AstCondition
  related?: readonly { subquery: AstNode }[]
}
type AstCondition = {
  type: string
  op?: string
  left?: { name?: string }
  right?: { value?: unknown }
  conditions?: readonly AstCondition[]
  related?: { subquery: AstNode }
}

const sampleArgumentsByQuery: Record<string, object> = {
  chatMessages: { chatId: 'chat-probe', limit: 50, since: 0 },
  chatEarlierRoot: { chatId: 'chat-probe', before: 1 },
  searchMessages: { text: 'probe' },
  chatPinnedSteps: { chatId: 'chat-probe' },
  chatOwnPrompt: { chatId: 'chat-probe' },
  chatBrowserPages: { chatId: 'chat-probe' },
  chatUsage: { chatId: 'chat-probe' },
  monthUsage: { month: '2026-12' },
}
const subqueriesOf = (condition: AstCondition | undefined): AstNode[] => [
  ...(condition?.related ? [condition.related.subquery] : []),
  ...(condition?.conditions ?? []).flatMap(subqueriesOf),
]
const nodesOf = (node: AstNode): AstNode[] => [
  node,
  ...subqueriesOf(node.where).flatMap(nodesOf),
  ...(node.related ?? []).flatMap(({ subquery }) => nodesOf(subquery)),
]
const isKeptCondition = ({ type, op, left, right }: AstCondition) =>
  type === 'simple' && left?.name === 'hidden' && op === '=' && right?.value === false
const keepsHistory = ({ where }: AstNode) =>
  where !== undefined &&
  (isKeptCondition(where) || (where.type === 'and' && (where.conditions ?? []).some(isKeptCondition)))

const builtQueries = Object.entries(queries).flatMap(([name, query]) => {
  if (typeof query === 'string') return []
  const built = query.fn({ ctx: probeContext, args: sampleArgumentsByQuery[name] } as never) as unknown as {
    ast: AstNode
  }
  return [{ name, nodes: nodesOf(built.ast) }]
})

test('every synced query, and every subquery in it, that reads messages leaves out the messages the history period hides', () => {
  const unkept = builtQueries.flatMap(({ name, nodes }) =>
    nodes.filter((node) => node.table === 'messages' && !keepsHistory(node)).map(() => name),
  )
  expect(unkept).toEqual([])
})

const conditionsOf = (condition: AstCondition | undefined): AstCondition[] =>
  condition ? [condition, ...(condition.conditions ?? []).flatMap(conditionsOf)] : []

test('every synced query has no not(exists()), which Zero refuses on the client', () => {
  const refusedOnClient = builtQueries.flatMap(({ name, nodes }) =>
    nodes
      .flatMap(({ where }) => conditionsOf(where))
      .filter(({ op }) => op === 'NOT EXISTS')
      .map(() => name),
  )
  expect(refusedOnClient).toEqual([])
})

const workspacePlansWhereOf = (ctx: ZeroContext) =>
  (queries.workspacePlans.fn({ ctx, args: undefined } as never) as never as { ast: { where: unknown } }).ast.where

test('the browser and the server sync the plans of the workspace with billing on, and none with billing off', () => {
  expect(workspacePlansWhereOf({ ...probeContext, billing: 'stripe' })).toEqual({
    type: 'simple',
    left: { type: 'column', name: 'workspaceId' },
    right: { type: 'literal', value: probeContext.workspaceId },
    op: '=',
  })
  for (const billing of ['off', undefined] as const)
    expect(workspacePlansWhereOf({ ...probeContext, billing })).toEqual({
      type: 'and',
      conditions: [
        {
          type: 'simple',
          left: { type: 'column', name: 'workspaceId' },
          right: { type: 'literal', value: probeContext.workspaceId },
          op: '=',
        },
        { type: 'simple', left: { type: 'column', name: 'plan' }, right: { type: 'literal', value: null }, op: 'IS' },
      ],
    })
})

test('a chat window asks for at least one and at most the maximum number of messages, from the newest, before a message or between two', () => {
  const windowOf = (limit: number, beforeSeq?: number, fromSeq?: number) => () =>
    queries.chatMessages.fn({
      ctx: probeContext,
      args: {
        chatId: 'chat-probe',
        limit,
        since: 0,
        ...(beforeSeq !== undefined && { beforeSeq }),
        ...(fromSeq !== undefined && { fromSeq }),
      },
    } as never)
  expect(windowOf(chatMessagesMaximumLimit)).not.toThrow()
  expect(windowOf(chatMessagesMaximumLimit, 4000)).not.toThrow()
  for (const limit of [chatMessagesMaximumLimit + 1, 0, -1, 1.5, Number.POSITIVE_INFINITY])
    expect(windowOf(limit)).toThrow('Validation failed for query chatMessages')
  for (const beforeSeq of [0, -1, 1.5, Number.POSITIVE_INFINITY])
    expect(windowOf(50, beforeSeq)).toThrow('Validation failed for query chatMessages')
  const before = JSON.stringify((windowOf(50, 4000)() as unknown as { ast: unknown }).ast)
  expect(before).toContain('"op":"<"')
  expect(before).toContain('"value":4000')
  for (const fromSeq of [0, -1, 1.5, Number.POSITIVE_INFINITY])
    expect(windowOf(50, 4000, fromSeq)).toThrow('Validation failed for query chatMessages')
  const between = JSON.stringify((windowOf(chatMessagesMaximumLimit, 4000, 3880)() as unknown as { ast: unknown }).ast)
  expect(between).toContain('"op":">="')
  expect(between).toContain('"value":3880')
  expect(between).toContain('"value":4000')
})
