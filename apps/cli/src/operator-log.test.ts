import { expect, test } from 'bun:test'
import { listOperatorLog, operatorLogLinesOf } from './operator-log.ts'
import { workspaceLinkKeyOf } from './workspace-link.ts'

const settings = { origin: 'https://spyria.example.com', key: workspaceLinkKeyOf('integration-test-secret') }
const sha256 = 'a'.repeat(64)

test('the operator log lists each action on a workspace in UTC, with who created it by sign-up and whether they came for Team, the archive of a removal and the plan set', async () => {
  const requests: string[] = []
  const entries = await listOperatorLog(settings, async (url, init) => {
    requests.push(`${init.method} ${new URL(url).pathname}`)
    return Response.json({
      entries: [
        {
          action: 'self_serve_created',
          workspaceId: 'w-olive',
          workspaceName: 'Olive',
          archive: null,
          plan: null,
          selfServe: { email: 'olive@example.com', asksForTeam: true },
          recordedAt: '2026-12-09T08:00:00.000Z',
        },
        {
          action: 'self_serve_created',
          workspaceId: 'w-dana',
          workspaceName: 'Dana',
          archive: null,
          plan: null,
          selfServe: { email: 'dana@example.com', asksForTeam: false },
          recordedAt: '2026-12-09T08:30:00.000Z',
        },
        {
          action: 'suspended',
          workspaceId: 'w-umbrella',
          workspaceName: 'Umbrella',
          archive: null,
          recordedAt: '2026-12-10T09:00:00.000Z',
        },
        {
          action: 'resumed',
          workspaceId: 'w-umbrella',
          workspaceName: 'Umbrella',
          archive: null,
          recordedAt: '2026-12-11T09:30:00.000Z',
        },
        {
          action: 'removed',
          workspaceId: 'w-umbrella',
          workspaceName: 'Umbrella',
          archive: { file: 'umbrella.ndjson.gz', bytes: 2048, sha256, counts: { member: 2 } },
          recordedAt: '2026-12-17T10:00:00.000Z',
        },
        {
          action: 'plan_set',
          workspaceId: 'w-umbrella',
          workspaceName: 'Umbrella',
          archive: null,
          plan: { plan: 'enterprise', includedRuntimeHours: null },
          recordedAt: '2026-12-17T10:03:00.000Z',
        },
        {
          action: 'erased',
          workspaceId: 'w-umbrella',
          workspaceName: 'Umbrella',
          archive: null,
          recordedAt: '2026-12-17T10:06:00.000Z',
        },
      ],
    })
  })
  expect(requests).toEqual(['GET /operator/log'])
  expect(operatorLogLinesOf(entries)).toEqual([
    'When (UTC)           Action              Workspace   Name      Details',
    '2026-12-09 08:00:00  Created by sign-up  w-olive     Olive     By olive@example.com, came for the Team plan',
    '2026-12-09 08:30:00  Created by sign-up  w-dana      Dana      By dana@example.com',
    '2026-12-10 09:00:00  Suspended           w-umbrella  Umbrella  -',
    '2026-12-11 09:30:00  Turned back on      w-umbrella  Umbrella  -',
    `2026-12-17 10:00:00  Removed             w-umbrella  Umbrella  umbrella.ndjson.gz, 2048 bytes, SHA-256 ${sha256}`,
    '2026-12-17 10:03:00  Plan set            w-umbrella  Umbrella  Enterprise, no cap on runtime hours',
    '2026-12-17 10:06:00  Erased              w-umbrella  Umbrella  -',
  ])
  expect(operatorLogLinesOf([])).toEqual(['Nothing has been done to a workspace of this Spyria yet'])
})
