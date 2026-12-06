import { afterAll, afterEach, expect, test } from 'bun:test'
import { createApp } from '../app.ts'
import {
  acme,
  aliceInAcme,
  bobInAcme,
  openSharedTestApp,
  sessionTokenOf,
  testAuthSettings,
  testSecretsKeyring,
  waitFor,
} from '../testing/testing.ts'
import { createRuntimeHostGateway, serverWebSocket } from './gateway.ts'

const { database } = await openSharedTestApp()
const publishedHostImage = `ghcr.io/camil-h/spyria-host@sha256:${'c'.repeat(64)}`
const selfUpdatingProtocol = 6
const servedWith = ({ minimumHostProtocol, image }: { minimumHostProtocol?: number; image?: string }) => {
  const gateway = createRuntimeHostGateway({
    secretsKeyring: testSecretsKeyring,
    databases: () => [database],
    pingIntervalMilliseconds: 100,
    minimumHostProtocol,
  })
  const app = createApp({ database, ...testAuthSettings, runtimeHosts: gateway, publishedHostImage: image })
  return { app, server: Bun.serve({ port: 0, fetch: app.fetch, websocket: serverWebSocket }) }
}
const current = servedWith({ image: publishedHostImage })
const raisedMinimum = servedWith({ minimumHostProtocol: selfUpdatingProtocol + 1, image: publishedHostImage })
const withoutImage = servedWith({})
const openedSockets: WebSocket[] = []
afterEach(() => {
  for (const socket of openedSockets.splice(0)) socket.close()
})
afterAll(() => {
  for (const { server } of [current, raisedMinimum, withoutImage]) void server.stop(true)
})

type Member = { workspaceId: string; userId: string }
type Frame = { type: string; [field: string]: unknown }
type Served = typeof current
const hostSystem = {
  cpus: 4,
  memoryBytes: 8 * 1024 ** 3,
  dockerVersion: '29.0.0',
  rootless: false,
  cgroupDriver: 'systemd',
  limitsEnforced: true,
}

const postAs = async ({ app }: Served, member: Member, path: string, body?: object) => {
  const response = await app.request(path, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${await sessionTokenOf(database, member.workspaceId, member.userId)}`,
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, body: (await response.json().catch(() => null)) as Record<string, string> | null }
}
const requestUpdate = (member: Member, hostId: string, served = current) =>
  postAs(served, member, `/api/runtime-hosts/${hostId}/update`)
const hostRow = async (hostId: string) => {
  const [row] = await database.$client`select * from runtime_hosts where id = ${hostId}`
  if (!row) throw new Error(`No runtime host ${hostId}`)
  return row
}

const connectFakeHost = async ({ server }: Served, updateRefusal?: string) => {
  const socket = new WebSocket(`ws://localhost:${server.port}/host`)
  openedSockets.push(socket)
  const frames: Frame[] = []
  let closure: { code: number } | undefined
  socket.onclose = (event) => {
    closure = { code: event.code }
  }
  socket.onmessage = (message) => {
    const frame = JSON.parse(String(message.data)) as Frame
    if (frame.type === 'ping') socket.send(JSON.stringify({ type: 'pong' }))
    if (frame.type === 'cmd' && frame.op === 'update_host')
      socket.send(
        JSON.stringify({ type: 'res', id: frame.id, ...(updateRefusal ? { error: updateRefusal } : { data: null }) }),
      )
    frames.push(frame)
  }
  await new Promise((resolve) => {
    socket.onopen = resolve
  })
  return { socket, frames, closure: () => closure, send: (frame: object) => socket.send(JSON.stringify(frame)) }
}

const pairedHost = async ({
  served = current,
  member = aliceInAcme,
  personal = false,
  protocolVersion = selfUpdatingProtocol,
  updatesItself = true,
  updateRefusal,
}: {
  served?: Served
  member?: Member
  personal?: boolean
  protocolVersion?: number
  updatesItself?: boolean
  updateRefusal?: string
} = {}) => {
  const { body } = await postAs(served, member, '/api/runtime-hosts', personal ? { personal } : { name: 'Build box' })
  if (!body?.id || !body.code) throw new Error('Adding a host failed')
  const claiming = await connectFakeHost(served)
  claiming.send({ type: 'claim', code: body.code })
  await waitFor(() => claiming.frames.some((frame) => frame.type === 'token'))
  const token = String(claiming.frames.find((frame) => frame.type === 'token')?.token)
  claiming.socket.close()
  const host = await connectFakeHost(served, updateRefusal)
  host.send({
    type: 'hello',
    token,
    system: hostSystem,
    hostVersion: '1.3.0',
    protocolVersion,
    updatesItself,
    ...(personal && { personal, signedIn: [] }),
  })
  await waitFor(async () => (await hostRow(body.id ?? '')).last_seen_at !== null || host.closure() !== undefined)
  return { id: body.id, host }
}
const updateCommandsOf = (frames: Frame[]) =>
  frames.filter((frame) => frame.type === 'cmd' && frame.op === 'update_host').map((frame) => frame.args)

test('As an admin, I update a workspace host that can update itself, and it is told to replace itself with the published host image', async () => {
  const { id, host } = await pairedHost()
  expect((await hostRow(id)).capacity).toMatchObject({ updatesItself: true })
  expect(await requestUpdate(aliceInAcme, id)).toEqual({ status: 202, body: null })
  await waitFor(() => updateCommandsOf(host.frames).length > 0)
  expect(updateCommandsOf(host.frames)).toEqual([{ image: publishedHostImage }])
})

test('a member updates their own machine but not a workspace host, nor the machine of another member', async () => {
  const workspaceHost = await pairedHost()
  const aliceMachine = await pairedHost({ personal: true })
  const bobMachine = await pairedHost({ member: bobInAcme, personal: true })
  expect(await requestUpdate(bobInAcme, workspaceHost.id)).toMatchObject({
    status: 403,
    body: { error: 'missing_workspace_permission' },
  })
  expect(await requestUpdate(bobInAcme, aliceMachine.id)).toMatchObject({
    status: 404,
    body: { error: 'host_not_found' },
  })
  expect(await requestUpdate(bobInAcme, bobMachine.id)).toEqual({ status: 202, body: null })
  await waitFor(() => updateCommandsOf(bobMachine.host.frames).length > 0)
  expect(updateCommandsOf(workspaceHost.host.frames)).toEqual([])
  expect(updateCommandsOf(aliceMachine.host.frames)).toEqual([])
})

test('an update is refused for a host that cannot update itself, a disconnected host and a Spyria without a published host image', async () => {
  const unable = await pairedHost({ updatesItself: false })
  expect(await requestUpdate(aliceInAcme, unable.id)).toMatchObject({
    status: 409,
    body: { error: 'host_does_not_update_itself' },
  })
  const olderProtocol = await pairedHost({ protocolVersion: selfUpdatingProtocol - 1 })
  expect(await requestUpdate(aliceInAcme, olderProtocol.id)).toMatchObject({
    status: 409,
    body: { error: 'host_does_not_update_itself' },
  })
  const disconnected = await pairedHost()
  disconnected.host.socket.close()
  await waitFor(async () => (await hostRow(disconnected.id)).status === 'offline')
  expect(await requestUpdate(aliceInAcme, disconnected.id)).toMatchObject({
    status: 409,
    body: { error: 'host_not_reachable' },
  })
  const unpublished = await pairedHost({ served: withoutImage })
  expect(await requestUpdate(aliceInAcme, unpublished.id, withoutImage)).toMatchObject({
    status: 409,
    body: { error: 'host_image_unknown' },
  })
  for (const { host } of [unable, olderProtocol, unpublished]) expect(updateCommandsOf(host.frames)).toEqual([])
})

test('a host below the minimum protocol that can update itself stays connected but offline, takes no runtime work and can be updated', async () => {
  const { id, host } = await pairedHost({ served: raisedMinimum })
  expect(await hostRow(id)).toMatchObject({
    workspace_id: acme,
    status: 'offline',
    host_version: '1.3.0',
    protocol_version: selfUpdatingProtocol,
    capacity: expect.objectContaining({ updatesItself: true }),
  })
  host.send({ type: 'heartbeat', memoryFreeBytes: 1, running: 0 })
  await Bun.sleep(300)
  expect(host.closure()).toBeUndefined()
  expect(host.frames.filter((frame) => frame.type === 'cmd')).toEqual([])
  expect((await hostRow(id)).status).toBe('offline')
  expect(await requestUpdate(aliceInAcme, id, raisedMinimum)).toEqual({ status: 202, body: null })
  await waitFor(() => updateCommandsOf(host.frames).length > 0)
  expect(updateCommandsOf(host.frames)).toEqual([{ image: publishedHostImage }])
})

test('a host below the minimum protocol that cannot update itself is still refused with the update command', async () => {
  const { id, host } = await pairedHost({ served: raisedMinimum, updatesItself: false })
  await waitFor(() => host.closure() !== undefined)
  expect(host.closure()).toEqual({ code: 4001 })
  expect(host.frames.find((frame) => frame.type === 'refused')).toMatchObject({ code: 'host_out_of_date' })
  expect((await hostRow(id)).status).not.toBe('online')
})

test('a host that refuses to start its update answers the admin with its reason', async () => {
  const { id } = await pairedHost({ updateRefusal: 'refused: an update of this host is already running' })
  expect(await requestUpdate(aliceInAcme, id)).toEqual({
    status: 409,
    body: {
      error: 'host_update_failed',
      message: 'The host could not start its update: an update of this host is already running',
    },
  })
})
