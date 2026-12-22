import { expect, test } from 'bun:test'
import type { Transaction } from '@rocicorp/zero'
import { DomainError } from '@spyria/kernel'
import { caseVariantsOf, likeEscaped, queries, transactorOver, type ZeroContext } from './zero-queries.ts'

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

const historySince = 1_700_000_000_000
const sampleArgumentsByQuery: Record<string, object> = {
  chatMessages: { chatId: 'chat-probe', limit: 50, since: 0 },
  chatEarlierRoot: { chatId: 'chat-probe', before: 1 },
  searchMessages: { text: 'probe' },
  chatPinnedSteps: { chatId: 'chat-probe' },
  chatOwnPrompt: { chatId: 'chat-probe' },
  chatBrowserPages: { chatId: 'chat-probe' },
  chatUsage: { chatId: 'chat-probe' },
  monthUsage: { month: '2026-12' },
  latestMessages: {},
  followedThreadReplies: {},
  latestAgentActivity: {},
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
  type === 'simple' && left?.name === 'historyDatedAt' && op === '>=' && right?.value === historySince
const keepsHistory = ({ where }: AstNode) =>
  where !== undefined &&
  (isKeptCondition(where) || (where.type === 'and' && (where.conditions ?? []).some(isKeptCondition)))

test('every synced query, and every subquery in it, that reads messages keeps to the history period', () => {
  const unkept = Object.entries(queries).flatMap(([name, query]) => {
    if (typeof query === 'string') return []
    const built = query.fn({
      ctx: { ...probeContext, historySince },
      args: sampleArgumentsByQuery[name],
    } as never) as unknown as { ast: AstNode }
    return nodesOf(built.ast)
      .filter((node) => node.table === 'messages' && !keepsHistory(node))
      .map(() => name)
  })
  expect(unkept).toEqual([])
})

const conditionsOf = (condition: AstCondition | undefined): AstCondition[] =>
  condition ? [condition, ...(condition.conditions ?? []).flatMap(conditionsOf)] : []

test('every synced query the client runs, which knows no history period, has no not(exists()), which Zero refuses on the client', () => {
  const refusedOnClient = Object.entries(queries).flatMap(([name, query]) => {
    if (typeof query === 'string') return []
    const built = query.fn({ ctx: probeContext, args: sampleArgumentsByQuery[name] } as never) as unknown as {
      ast: AstNode
    }
    return nodesOf(built.ast)
      .flatMap(({ where }) => conditionsOf(where))
      .filter(({ op }) => op === 'NOT EXISTS')
      .map(() => name)
  })
  expect(refusedOnClient).toEqual([])
})

const historyDatedQueries = [
  'chatMessages',
  'chatEarlierRoot',
  'chatPinnedSteps',
  'chatOwnPrompt',
  'searchMessages',
  'latestMessages',
  'followedThreadReplies',
  'latestAgentActivity',
] as const
const astOf = (name: (typeof historyDatedQueries)[number], ctx: ZeroContext, args: object) =>
  JSON.stringify(
    (
      queries[name].fn({ ctx, args: { ...sampleArgumentsByQuery[name], ...args } } as never) as never as {
        ast: AstNode
      }
    ).ast,
  )

test('the browser, passing the history date it reads, builds every query of messages the server builds, and the server keeps to its own date', () => {
  for (const name of historyDatedQueries) {
    expect(astOf(name, probeContext, { historySince })).toBe(astOf(name, { ...probeContext, historySince }, {}))
    expect(astOf(name, probeContext, {})).toBe(astOf(name, { ...probeContext, historySince: null }, {}))
    expect(astOf(name, { ...probeContext, historySince: null }, { historySince })).toBe(
      astOf(name, { ...probeContext, historySince: null }, {}),
    )
    expect(astOf(name, { ...probeContext, historySince }, { historySince: 0 })).toBe(
      astOf(name, { ...probeContext, historySince }, {}),
    )
  }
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
    expect(workspacePlansWhereOf({ ...probeContext, billing })).toEqual({ type: 'or', conditions: [] })
})
