import { afterAll, expect, test } from 'bun:test'
import type { AST } from '@rocicorp/zero'
import type { ServerSchema } from '@rocicorp/zero/server'
import { executePostgresQuery } from '@rocicorp/zero/server'
import { zeroDrizzle } from '@rocicorp/zero/server/adapters/drizzle'
import { llmCredentials } from '@spyria/db/postgres'
import { createTestDatabase, databaseDropTimeoutMilliseconds } from '@spyria/db/testing'
import { schema } from '@spyria/db/zero'
import { queries } from '@spyria/db/zero-queries'
import { minimumHostProtocol } from '@spyria/kernel'
import { llmCredentialsPath } from '@spyria/profile/server'
import { createApp } from './app.ts'
import { issueSessionToken } from './auth/session-tokens.ts'
import { openSessions } from './auth/sessions.ts'
import { acme, alice, bob, globex, lee, sessionTokenOf, testAuthSettings } from './testing/testing.ts'

const testDatabase = await createTestDatabase()
const otherDatabase = await createTestDatabase()
afterAll(async () => {
  await testDatabase.drop()
  await otherDatabase.drop()
}, databaseDropTimeoutMilliseconds)

const app = createApp({ database: testDatabase.database, ...testAuthSettings })
const memberPrivateTables = ['read_markers', 'thread_read_markers', 'llm_credentials', 'tool_approvals']
type ReplicatedTable = {
  name: string
  serverName?: string
  primaryKey: readonly string[]
  columns: Record<string, { type: string; optional?: boolean; serverName?: string }>
}
const replicatedTables: ReplicatedTable[] = Object.values(schema.tables)
const serverNameOf = (name: string, column: { serverName?: string }) => column.serverName ?? name

const serverNamedSchema = {
  ...schema,
  tables: Object.fromEntries(
    replicatedTables.map((table) => [
      serverNameOf(table.name, table),
      {
        name: serverNameOf(table.name, table),
        primaryKey: table.primaryKey.map((column) => serverNameOf(column, table.columns[column] ?? {})),
        columns: Object.fromEntries(
          Object.entries(table.columns).map(([name, column]) => [
            serverNameOf(name, column),
            { type: column.type, optional: column.optional },
          ]),
        ),
      },
    ]),
  ),
}

const serverSchema: ServerSchema = {}
for (const column of await testDatabase.database.$client<{ table: string; column: string; type: string }[]>`
  select table_name as table, column_name as column, data_type as type
  from information_schema.columns where table_schema = 'public'`)
  serverSchema[column.table] = {
    ...serverSchema[column.table],
    [column.column]: { type: column.type, isEnum: false, isArray: false },
  }

const dbProvider = zeroDrizzle(schema, testDatabase.database)
const listed = { singular: false, relationships: {} }
const windowFormat = { singular: false, relationships: { replies: listed, threadReplies: listed } }
type Row = Record<string, unknown>
const rowsOf = async (ast: AST) => {
  const rows = (await dbProvider.transaction(
    (transaction) =>
      executePostgresQuery(
        transaction.dbTransaction,
        ast,
        ast.related?.length ? windowFormat : listed,
        serverNamedSchema as unknown as typeof schema,
        serverSchema,
      ) as Promise<Row[]>,
  )) as Row[]
  const flattened = rows.flatMap(({ replies, threadReplies, ...row }) => [
    row,
    ...((replies as Row[] | undefined) ?? []),
    ...((threadReplies as Row[] | undefined) ?? []),
  ])
  return [...new Map(flattened.map((row) => [JSON.stringify([row.id ?? row, row.chat_id]), row])).values()]
}

const tokenOf = (workspace: string, user: string) => sessionTokenOf(testDatabase.database, workspace, user)

const perChatReads: Record<string, (chatId: string) => readonly [string, object]> = {
  messages: (chatId) => ['chatMessages', { chatId, limit: 1000, since: 0 }],
  usageEntries: (chatId) => ['chatUsage', { chatId }],
  browserPages: (chatId) => ['chatBrowserPages', { chatId }],
}
const allChatIds = (await testDatabase.database.$client<{ id: string }[]>`select id from chats`).map(({ id }) => id)

const transformOf = async (token: string, requests: readonly { id: string; name: string; args: unknown[] }[]) => {
  const response = await app.request('/api/query', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(['transform', requests]),
  })
  const body = (await response.json()) as { queries: { id: string; ast: AST }[] }
  return { status: response.status, astByTable: new Map(body.queries.map(({ id, ast }) => [id, ast])) }
}
const transform = (token: string, args: unknown[] = []) =>
  transformOf(
    token,
    replicatedTables.filter(({ name }) => !perChatReads[name]).map(({ name }) => ({ id: name, name, args })),
  )
const readPerChat = async (token: string, readOf: (chatId: string) => readonly [string, object]) => {
  const { astByTable } = await transformOf(
    token,
    allChatIds.map((chatId) => {
      const [name, args] = readOf(chatId)
      return { id: chatId, name, args: [args] }
    }),
  )
  return (await Promise.all([...astByTable.values()].map(rowsOf))).flat()
}

const readAll = async (workspace: string, user: string) => {
  const token = await tokenOf(workspace, user)
  const { astByTable } = await transform(token)
  return new Map(
    await Promise.all(
      replicatedTables.map(async (table) => {
        const readOf = perChatReads[table.name]
        const rows = readOf ? await readPerChat(token, readOf) : await rowsOf(astByTable.get(table.name) as AST)
        return [serverNameOf(table.name, table), rows] as const
      }),
    ),
  )
}

const expectedCount = async (table: string, workspace: string, user: string) => {
  const participatedChats = `select chat_id from chat_participants where workspace_id = '${workspace}' and user_id = '${user}'`
  const readableChats = `select id from chats where workspace_id = '${workspace}' and (visibility = 'public'
    or id in (${participatedChats}))`
  const userCondition = memberPrivateTables.includes(table) ? `and user_id = '${user}'` : ''
  const ownerCondition = table === 'projects' ? `and owner_user_id = '${user}'` : ''
  const chatCondition =
    table === 'chats'
      ? `and id in (${readableChats})`
      : serverSchema[table]?.chat_id
        ? `and chat_id in (${readableChats})`
        : table === 'tool_connections'
          ? `and user_id = '${user}'`
          : ''
  const [{ count }] = await testDatabase.database.$client.unsafe<[{ count: number }]>(
    `select count(*)::int as count from "${table}" where workspace_id = '${workspace}' ${userCondition} ${ownerCondition} ${chatCondition}`,
  )
  return count
}

const readers = [
  { name: 'Alice in Acme', workspace: acme, user: alice },
  { name: 'Alice in Globex', workspace: globex, user: alice },
  { name: 'Bob in Acme', workspace: acme, user: bob },
  { name: 'Lee in Acme', workspace: acme, user: lee },
]
await testDatabase.database.$client`
  insert into thread_read_markers (workspace_id, user_id, chat_id, thread_root_id, last_read_seq)
  select ${acme}, reader.user_id, message.chat_id, message.id, 1
  from messages message cross join (values (${alice}), (${bob}), (${lee})) as reader (user_id)
  where message.workspace_id = ${acme} and message.id in ('message-welcome-1', 'message-invoice-1')`
await testDatabase.database.$client`
  insert into workspace_connections (workspace_id, id, name, gateway_name, url, sign_in, header_name, tools, is_reviewed)
  values (${acme}, 'connection-acme-crm', 'CRM', 'crm_api001', 'http://crm/mcp', 'shared', null, '[]', true),
    (${acme}, 'connection-acme-docs', 'Docs', 'docs_api001', 'http://docs/mcp', 'member', null, '[]', true),
    (${globex}, 'connection-globex-erp', 'ERP', 'erp_api001', 'http://erp/mcp', 'shared', null, '[]', true)`
await testDatabase.database.$client`
  insert into connection_access (workspace_id, connection_id, role_id, level, tool_changes)
  values (${acme}, 'connection-acme-crm', 'member', 'write', '{}'),
    (${acme}, 'connection-acme-docs', 'admin', 'read', '{}'),
    (${globex}, 'connection-globex-erp', 'member', 'none', '{}')`
await testDatabase.database.$client`
  insert into tool_approvals (workspace_id, user_id, connection_id, server_approval, tool_approvals)
  values (${acme}, ${alice}, 'connection-acme-crm', 'always', '{}'),
    (${acme}, ${bob}, 'connection-acme-crm', null, '{"lookup":"always"}')`
await testDatabase.database.$client`
  insert into tool_connections (workspace_id, user_id, connection_id, status)
  values (${acme}, ${alice}, 'connection-acme-docs', 'Needs reconnection'),
    (${acme}, ${bob}, 'connection-acme-docs', 'Connected')`
const rowsByReader = new Map(
  await Promise.all(
    readers.map(async (reader) => [reader.name, await readAll(reader.workspace, reader.user)] as const),
  ),
)
const tenantTables = replicatedTables
  .map((table) => serverNameOf(table.name, table))
  .filter((table) => table !== 'users' && table !== 'workspaces')

test('there is one synced query per replicated table, messages, usage and pages read per chat or month, and messages searched by text', () => {
  expect(
    Object.keys(queries)
      .filter((key) => key !== '~')
      .sort(),
  ).toEqual(
    [
      ...replicatedTables.map(({ name }) => name).filter((name) => !perChatReads[name]),
      'latestMessages',
      'latestAgentActivity',
      'followedThreadReplies',
      'chatMessages',
      'chatEarlierRoot',
      'chatPinnedSteps',
      'chatOwnPrompt',
      'chatBrowserPages',
      'chatUsage',
      'monthUsage',
      'searchMessages',
    ].sort(),
  )
})

test.each(readers)(
  '$name reads the newest window, the root before it, pinned steps and month usage only of the chats it may read',
  async (reader) => {
    const token = await tokenOf(reader.workspace, reader.user)
    const readableChatIds = new Set(
      rowsByReader
        .get(reader.name)
        ?.get('chats')
        ?.map((row) => row.id),
    )
    const month = new Date().toISOString().slice(0, 7)
    const roots = await readPerChat(token, (chatId) => ['chatMessages', { chatId, limit: 1, since: 0 }])
    const earlier = await readPerChat(token, (chatId) => ['chatEarlierRoot', { chatId, before: Date.now() }])
    const pinned = await readPerChat(token, (chatId) => ['chatPinnedSteps', { chatId }])
    const { astByTable } = await transformOf(token, [{ id: 'month', name: 'monthUsage', args: [{ month }] }])
    const monthUsage = await rowsOf(astByTable.get('month') as AST)
    for (const row of [...roots, ...earlier, ...pinned, ...monthUsage])
      expect(readableChatIds.has(row.chat_id)).toBe(true)
    expect(roots.length).toBeGreaterThan(0)
    expect(earlier.length).toBeGreaterThan(0)
    expect(monthUsage).toEqual(
      (rowsByReader.get(reader.name)?.get('usage_entries') ?? []).filter((row) => row.month === month),
    )
  },
)

test.each(readers)(
  '$name reads only its own prompts of the chats it may read when it asks whether it prompted a chat',
  async (reader) => {
    const readableChatIds = new Set(
      rowsByReader
        .get(reader.name)
        ?.get('chats')
        ?.map((row) => row.id),
    )
    const ownPrompts = await readPerChat(await tokenOf(reader.workspace, reader.user), (chatId) => [
      'chatOwnPrompt',
      { chatId },
    ])
    for (const row of ownPrompts) {
      expect(readableChatIds.has(row.chat_id)).toBe(true)
      expect({ author: row.author_id, kind: row.kind }).toEqual({ author: reader.user, kind: 'member' })
    }
    expect(new Set(ownPrompts.map((row) => row.chat_id)).size).toBe(ownPrompts.length)
    if (reader.name === 'Alice in Acme') expect(ownPrompts.length).toBeGreaterThan(0)
  },
)

test('a chat window opens on the roots written since the time it asks from, and only a root older than that offers earlier messages', async () => {
  const token = await tokenOf(acme, alice)
  const isRoot = (row: Row) => row.thread_root_id === null && (row.reply_to_id === null || row.kind === 'member')
  const [{ newest = 0 } = {}] = await testDatabase.database.$client<{ newest: number }[]>`
    select floor(extract(epoch from max(created_at)) * 1000)::float8 as newest from messages
    where workspace_id = ${acme} and chat_id = 'chat-welcome' and thread_root_id is null`
  const rootsSince = async (since: number) =>
    (await readPerChat(token, (chatId) => ['chatMessages', { chatId, limit: 1000, since }])).filter(
      (row) => row.chat_id === 'chat-welcome' && isRoot(row),
    )
  const all = await rootsSince(0)
  const recent = await rootsSince(newest)
  expect(recent.length).toBeGreaterThan(0)
  expect(recent.length).toBeLessThan(all.length)
  expect(recent.map(({ id }) => id)).toEqual(all.map(({ id }) => id).slice(0, recent.length))
  const earlierRootIdsBefore = async (before: number) =>
    (await readPerChat(token, (chatId) => ['chatEarlierRoot', { chatId, before }]))
      .filter((row) => row.chat_id === 'chat-welcome')
      .map(({ id }) => id)
  expect(await earlierRootIdsBefore(newest)).toEqual([all[recent.length]?.id])
  expect(await earlierRootIdsBefore(0)).toEqual([])
})

test.each(readers.flatMap((reader) => tenantTables.map((table) => [reader.name, table, reader] as const)))(
  '%s reads only the rows of %s it may read in its own workspace',
  async (_, table, reader) => {
    const rows = rowsByReader.get(reader.name)?.get(table) ?? []
    expect(rows.filter((row) => row.workspace_id !== reader.workspace)).toEqual([])
    expect(rows.length).toBe(await expectedCount(table, reader.workspace, reader.user))
  },
)

test('a member reads the public channels and the private chats they take part in', () => {
  const chatIdsOf = (reader: string) =>
    rowsByReader
      .get(reader)
      ?.get('chats')
      ?.map((row) => row.id)
  expect(chatIdsOf('Alice in Acme')).toEqual([
    'chat-welcome',
    'chat-setup-helper',
    'chat-invoice-bug',
    'chat-standup',
    'chat-research',
  ])
  expect(chatIdsOf('Bob in Acme')).toEqual(['chat-welcome', 'chat-setup-helper', 'chat-invoice-bug', 'chat-standup'])
  expect(chatIdsOf('Lee in Acme')).toEqual(['chat-welcome', 'chat-invoice-bug', 'chat-standup'])
})

test('the member-private rows of Bob are not visible to Alice', () => {
  for (const table of memberPrivateTables) {
    expect(
      rowsByReader
        .get('Alice in Acme')
        ?.get(table)
        ?.filter((row) => row.user_id !== alice),
    ).toEqual([])
    expect(
      rowsByReader
        .get('Bob in Acme')
        ?.get(table)
        ?.filter((row) => row.user_id !== bob),
    ).toEqual([])
  }
})

test('workspace connections and the access of roles are visible to every member of their workspace only', () => {
  const columnOf = (reader: string, table: string, column: string) =>
    rowsByReader
      .get(reader)
      ?.get(table)
      ?.map((row) => row[column])
  for (const reader of ['Alice in Acme', 'Bob in Acme', 'Lee in Acme'])
    expect(columnOf(reader, 'workspace_connections', 'name')).toEqual(['CRM', 'Docs'])
  expect(columnOf('Alice in Globex', 'workspace_connections', 'name')).toEqual(['ERP'])
  const accessOf = (reader: string) =>
    rowsByReader
      .get(reader)
      ?.get('connection_access')
      ?.map((row) => `${row.connection_id}:${row.role_id}`)
      .toSorted()
  for (const reader of ['Alice in Acme', 'Bob in Acme', 'Lee in Acme'])
    expect(accessOf(reader)).toEqual(['connection-acme-crm:member', 'connection-acme-docs:admin'])
  expect(accessOf('Alice in Globex')).toEqual(['connection-globex-erp:member'])
})

test('a member’s tool sign-ins are visible to them only, never to the participants of the chats they own', () => {
  const ownersOf = (reader: string) => [
    ...new Set(
      rowsByReader
        .get(reader)
        ?.get('tool_connections')
        ?.map((row) => row.user_id),
    ),
  ]
  expect(ownersOf('Alice in Acme')).toEqual([alice])
  expect(ownersOf('Bob in Acme')).toEqual([bob])
  expect(ownersOf('Lee in Acme')).toEqual([])
})

test('workspaces syncs only the current workspace, never another workspace of the member, and users lists the members of the current workspace', () => {
  const idsOf = (reader: string, table: string, column: string) =>
    rowsByReader
      .get(reader)
      ?.get(table)
      ?.map((row) => row[column])
  expect(idsOf('Alice in Acme', 'workspaces', 'workspace_id')).toEqual([acme])
  expect(idsOf('Alice in Globex', 'workspaces', 'workspace_id')).toEqual([globex])
  expect(idsOf('Bob in Acme', 'workspaces', 'workspace_id')).toEqual([acme])
  expect(idsOf('Alice in Acme', 'users', 'id')).toEqual([alice, bob, lee])
  expect(idsOf('Alice in Globex', 'users', 'id')).toEqual([alice])
})

test('crafted query arguments cannot reach another workspace or member', async () => {
  const token = await tokenOf(acme, alice)
  const plain = await transform(token)
  const crafted = await transform(token, [{ workspaceId: globex, userId: bob }])
  expect(crafted.status).toBe(200)
  expect(crafted.astByTable).toEqual(plain.astByTable)
  expect(JSON.stringify([...crafted.astByTable.values()])).not.toContain(globex)
})

test('a sign-in opens no session in a workspace without membership', async () => {
  expect(await openSessions(testDatabase.database, bob, globex)).toHaveLength(0)
})

test.each(['/api/query', '/api/mutate', llmCredentialsPath])(
  '%s refuses with 403 a valid token without membership and writes nothing',
  async (path) => {
    const { token } = await issueSessionToken(testAuthSettings.tokenSecret, {
      userId: bob,
      workspaceId: globex,
      sessionId: 'no-session',
    })
    const credentialCount = await testDatabase.database.$count(llmCredentials)
    const response = await app.request(path, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(['transform', []]),
    })
    expect(response.status).toBe(403)
    expect(await testDatabase.database.$count(llmCredentials)).toBe(credentialCount)
  },
)

test('with test hooks, the database claim of a token selects the database the server reads', async () => {
  await otherDatabase.database.$client`insert into users (id, email) values ('member-dana', 'dana@example.com')`
  await otherDatabase.database.$client`
    insert into memberships (workspace_id, user_id, role, display_name)
    values (${acme}, 'member-dana', 'member', 'Dana')`
  const multiDatabaseApp = createApp({
    database: testDatabase.database,
    ...testAuthSettings,
    testDatabaseByName: () => otherDatabase.database,
  })
  expect(await openSessions(testDatabase.database, 'member-dana', acme)).toHaveLength(0)
  const [danaSession] = await openSessions(otherDatabase.database, 'member-dana', acme)
  if (!danaSession) throw new Error('Dana has no session')
  expect(danaSession.userId).toBe('member-dana')
  const issued = await issueSessionToken(testAuthSettings.tokenSecret, danaSession, {
    databaseName: otherDatabase.name,
  })
  const queryWith = (server: typeof app) =>
    server.request('/api/query', {
      method: 'POST',
      headers: { authorization: `Bearer ${issued.token}` },
      body: JSON.stringify(['transform', []]),
    })
  expect((await queryWith(multiDatabaseApp)).status).toBe(200)
  expect((await queryWith(app)).status).toBe(403)
})

test('the routing read tells a member whether a workspace host of their workspace takes work, without host details', async () => {
  const spyriaRuntimeAvailableFor = async (user: string) =>
    (
      (await (
        await app.request('/api/chats/chat-invoice-bug/routing', {
          headers: { authorization: `Bearer ${await tokenOf(acme, user)}` },
        })
      ).json()) as { spyriaRuntimeAvailable: boolean }
    ).spyriaRuntimeAvailable
  const addHost = (workspace: string, id: string, status: string, ownerId: string | null) =>
    testDatabase.database.$client`
      insert into runtime_hosts (workspace_id, id, name, status, protocol_version, running_runtimes, created_by, owner_id, created_at)
      values (${workspace}, ${id}, ${id}, ${status}, ${minimumHostProtocol}, 0, ${alice}, ${ownerId}, now())`
  try {
    await addHost(acme, 'host-acme-offline', 'offline', null)
    await addHost(acme, 'host-bob-machine', 'online', bob)
    await addHost(globex, 'host-globex-online', 'online', null)
    expect(await spyriaRuntimeAvailableFor(bob)).toBe(false)
    await testDatabase.database.$client`
      update runtime_hosts set status = 'online', protocol_version = ${minimumHostProtocol - 1} where id = 'host-acme-offline'`
    expect(await spyriaRuntimeAvailableFor(bob)).toBe(false)
    await testDatabase.database.$client`
      update runtime_hosts set protocol_version = ${minimumHostProtocol} where id = 'host-acme-offline'`
    expect(await spyriaRuntimeAvailableFor(bob)).toBe(true)
    expect(await spyriaRuntimeAvailableFor(alice)).toBe(true)
  } finally {
    await testDatabase.database.$client`
      delete from runtime_hosts where id in ('host-acme-offline', 'host-bob-machine', 'host-globex-online')`
  }
})

test('a request body over 1 MB is refused with 413 before any route reads it, except the larger bodies of Zero and GitHub webhooks', async () => {
  const overOneMegabyte = JSON.stringify({ workspaceId: 'x'.repeat(1024 * 1024) })
  const post = (path: string, headers: Record<string, string> = {}) =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: overOneMegabyte,
    })
  expect((await post('/auth/renew', { 'x-spyria-csrf': '1', origin: testAuthSettings.appOrigin })).status).toBe(413)
  expect((await post(llmCredentialsPath, { authorization: `Bearer ${await tokenOf(acme, alice)}` })).status).toBe(413)
  expect((await post('/api/github/webhooks')).status).toBe(401)
  expect((await post('/api/mutate', { authorization: `Bearer ${await tokenOf(acme, alice)}` })).status).not.toBe(413)
})
