import { afterAll, afterEach, expect, test } from 'bun:test'
import { createApp } from '../app.ts'
import {
  acme,
  aliceInAcme,
  openSharedTestApp,
  sessionTokenOf,
  testAuthSettings,
  testSecretsKeyring,
  waitFor,
} from '../testing/testing.ts'
import { createRuntimeHostGateway, serverWebSocket } from './gateway.ts'

const { database } = await openSharedTestApp()
const selfUpdateProtocol = 6
const serverVersion = '1.4.0'
const gateway = createRuntimeHostGateway({
  secretsKeyring: testSecretsKeyring,
  databases: () => [database],
  pingIntervalMilliseconds: 100,
  minimumHostProtocol: selfUpdateProtocol + 1,
})
const app = createApp({ database, ...testAuthSettings, runtimeHosts: gateway, version: serverVersion })
const server = Bun.serve({ port: 0, fetch: app.fetch, websocket: serverWebSocket })
const openedSockets: WebSocket[] = []
afterEach(() => {
  for (const socket of openedSockets.splice(0)) socket.close()
})
afterAll(() => {
  void server.stop(true)
})

type Frame = { type: string; [field: string]: unknown }
const hostSystem = {
  cpus: 4,
  memoryBytes: 8 * 1024 ** 3,
  dockerVersion: '29.0.0',
  rootless: false,
  cgroupDriver: 'systemd',
  limitsEnforced: true,
}

const postAs = async (path: string, body?: object) => {
  const response = await app.request(path, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${await sessionTokenOf(database, aliceInAcme.workspaceId, aliceInAcme.userId)}`,
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, body: (await response.json().catch(() => null)) as Record<string, string> | null }
}
const hostRow = async (hostId: string) => {
  const [row] = await database.$client`select * from runtime_hosts where id = ${hostId}`
  if (!row) throw new Error(`No runtime host ${hostId}`)
  return row
}

const connectFakeHost = async () => {
  const socket = new WebSocket(`ws://localhost:${server.port}/host`)
  openedSockets.push(socket)
  const frames: Frame[] = []
  let closeCode: number | undefined
  socket.onclose = (event) => {
    closeCode = event.code
  }
  socket.onmessage = (message) => {
    const frame = JSON.parse(String(message.data)) as Frame
    if (frame.type === 'ping') socket.send(JSON.stringify({ type: 'pong' }))
    if (frame.type === 'cmd' && frame.op === 'update_host')
      socket.send(JSON.stringify({ type: 'res', id: frame.id, data: null }))
    frames.push(frame)
  }
  await new Promise((resolve) => {
    socket.onopen = resolve
  })
  return { socket, frames, closeCode: () => closeCode, send: (frame: object) => socket.send(JSON.stringify(frame)) }
}

const helloWithProtocol = async (protocolVersion: number) => {
  const { body } = await postAs('/api/runtime-hosts', { name: 'Old box' })
  if (!body?.id || !body.code) throw new Error('Adding a host failed')
  const claiming = await connectFakeHost()
  claiming.send({ type: 'claim', code: body.code })
  await waitFor(() => claiming.frames.some((frame) => frame.type === 'token'))
  const token = String(claiming.frames.find((frame) => frame.type === 'token')?.token)
  claiming.socket.close()
  const host = await connectFakeHost()
  host.send({ type: 'hello', token, system: hostSystem, hostVersion: '1.3.0', protocolVersion })
  await waitFor(async () => (await hostRow(body.id ?? '')).protocol_version === protocolVersion)
  return { id: body.id, host }
}

test('a host too old for this Spyria that speaks the self-update protocol stays connected but offline, takes no work, and is updated from Spyria', async () => {
  const { id, host } = await helloWithProtocol(selfUpdateProtocol)
  expect(await hostRow(id)).toMatchObject({
    workspace_id: acme,
    status: 'offline',
    host_version: '1.3.0',
    capacity: expect.objectContaining({ awaitsUpdate: true }),
  })
  host.send({ type: 'heartbeat', memoryFreeBytes: 1, running: 0 })
  await Bun.sleep(300)
  expect(host.closeCode()).toBeUndefined()
  expect(host.frames.filter((frame) => frame.type === 'cmd')).toEqual([])
  expect((await hostRow(id)).status).toBe('offline')

  expect(await postAs(`/api/runtime-hosts/${id}/update`)).toEqual({ status: 200, body: null })
  expect(host.frames.filter((frame) => frame.type === 'cmd')).toEqual([
    expect.objectContaining({ op: 'update_host', args: { version: serverVersion } }),
  ])
})

test('once that host disconnects it no longer counts as waiting for an update, so an update is refused as offline', async () => {
  const { id, host } = await helloWithProtocol(selfUpdateProtocol)
  host.socket.close()
  await waitFor(async () => (await hostRow(id)).capacity?.awaitsUpdate === false)
  expect(await postAs(`/api/runtime-hosts/${id}/update`)).toMatchObject({
    status: 400,
    body: { error: 'host_offline' },
  })
})

test('a host too old for this Spyria that cannot update itself is still refused with the update command', async () => {
  const { id, host } = await helloWithProtocol(selfUpdateProtocol - 1)
  await waitFor(() => host.closeCode() !== undefined)
  expect(host.closeCode()).toBe(4001)
  expect(host.frames.find((frame) => frame.type === 'refused')).toMatchObject({ code: 'host_out_of_date' })
  expect((await hostRow(id)).status).not.toBe('online')
})
