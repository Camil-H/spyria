import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, type Page } from '@playwright/test'
import {
  machineTest as base,
  chipOf,
  machineSectionOf,
  machineToolOf,
  newRuntimeChat,
  openProfile,
  runsOnChipOf,
  runsOnOf,
  sessionOf,
} from '../fixtures.ts'
import type { WorkerStack } from '../stack.ts'
import { viteUrl } from '../stack-ports.ts'

export * from '../fixtures.ts'

export const openSession = async (page: Page, chipKind: Parameters<typeof chipOf>[1] = 'routed') => {
  if (!(await sessionOf(page).isVisible())) await chipOf(page, chipKind).click()
  await expect(sessionOf(page)).toBeVisible()
}
export const expectRunsOnLockedLocal = async (page: Page) => {
  await expect(runsOnOf(page)).toBeDisabled()
  await expect(runsOnOf(page)).toHaveText('Local')
}
export const runsOnStatusOf = (page: Page) => runsOnChipOf(page).getByRole('status', { name: 'Runtime' })
export const sessionStarted = (workerStack: WorkerStack, chatId: string) =>
  expect
    .poll(
      async () =>
        (await workerStack.database.$client`select agent_conversation_id from runtimes where chat_id = ${chatId}`)[0]
          ?.agent_conversation_id,
    )
    .toBeTruthy()
export const setUpButtonOf = (page: Page, toolName: string) =>
  machineToolOf(page, toolName).getByRole('button', { name: `Set up ${toolName}` })
export const newMachineSession = async (page: Page, name: string, option = 'Local · Claude Code') => {
  const chatId = await newRuntimeChat(page, name, option)
  await expect(chipOf(page, 'any')).toHaveText(`${option.replace('Local · ', '')} · subscription`)
  return chatId
}
export const urlOf = (command: string) => `${viteUrl}/h/${command.match(/\/h\/([A-Z0-9]{8})\b/)?.[1]}`
export const addMachine = async (page: Page) => {
  await openProfile(page, 'My machine')
  await machineSectionOf(page).getByRole('button', { name: 'Add my machine' }).click()
  const dialog = page.getByRole('dialog', { name: 'Add my machine' })
  const command = await dialog.getByRole('textbox', { name: 'Command' }).inputValue()
  await dialog.getByRole('button', { name: 'Close' }).click()
  return urlOf(command)
}

const hostProgram = new URL('../../../host/src/main.ts', import.meta.url).pathname
export const gibibyte = 1024 ** 3
export const e2eSpyriaVersion = '1.0.0'
export const fakeHostVersions = { hostVersion: e2eSpyriaVersion, protocolVersion: 5 }

type HostSystem = { cpus: number; memoryBytes: number; rootless: boolean; limitsEnforced: boolean }
type HostProcess = { output: () => string; exited: Promise<number | null>; stop: () => Promise<void> }
type FakeHost = { closed: Promise<string>; updateRequests: string[]; finishUpdate: () => void }
type FakeHostOptions = { hostVersion?: string; protocolVersion?: number; updateRefusal?: string }
type Hosts = {
  start: (url: string, stateDirectory?: string) => HostProcess
  newStateDirectory: () => string
  fake: (url: string, system: Partial<HostSystem>, options?: FakeHostOptions) => FakeHost
}

type FakeMachine = { closed: Promise<string>; heartbeat: (signedIn: string[]) => void; disconnect: () => void }
type PairingOptions = { personal?: boolean; signedIn?: string[]; outdated?: boolean }

const connectFakeHostSocket = (
  url: string,
  {
    hello,
    answersCommands = false,
    updateRefusal,
  }: { hello: object; answersCommands?: boolean; updateRefusal?: string },
) => {
  const { origin, pathname } = new URL(url)
  const hostUrl = `${origin.replace(/^http/, 'ws')}/host`
  const sockets: WebSocket[] = []
  const updateRequests: string[] = []
  const updateFinished = Promise.withResolvers<void>()
  let token = ''
  let refusedReason: string | undefined
  const open = (onOpen: (send: (frame: object) => void) => void) => {
    const socket = new WebSocket(hostUrl)
    sockets.push(socket)
    const send = (frame: object) => socket.send(JSON.stringify(frame))
    socket.onopen = () => onOpen(send)
    socket.onmessage = (message) => {
      const frame = JSON.parse(String(message.data))
      if (frame.type === 'ping') send({ type: 'pong' })
      if (frame.type === 'refused') refusedReason = String(frame.reason)
      if (frame.type === 'cmd' && frame.op === 'update_host') return answerUpdate(send, frame)
      if (answersCommands && frame.type === 'cmd')
        send({ type: 'res', id: frame.id, data: { status: 'missing', list: [] }[String(frame.op)] ?? null })
      if (frame.type === 'token') {
        token = frame.token
        send({ type: 'hello', token, ...hello })
      }
    }
    return { socket, send }
  }
  const answerUpdate = async (send: (frame: object) => void, frame: { id: number; args: { version: string } }) => {
    updateRequests.push(frame.args.version)
    await updateFinished.promise
    if (updateRefusal) return send({ type: 'res', id: frame.id, error: updateRefusal })
    send({ type: 'res', id: frame.id, data: null })
    open((sendFromUpdatedHost) =>
      sendFromUpdatedHost({ type: 'hello', token, ...hello, hostVersion: frame.args.version }),
    )
  }
  const { socket, send } = open((sendClaim) => sendClaim({ type: 'claim', code: pathname.split('/').at(-1) }))
  const closed = new Promise<string>((resolve) =>
    socket.addEventListener('close', (event) => resolve(refusedReason ?? event.reason)),
  )
  const close = () => {
    for (const openedSocket of sockets) openedSocket.close()
  }
  return { close, send, closed, updateRequests, finishUpdate: updateFinished.resolve }
}

export const hostTest = base.extend<{ hosts: Hosts; pair: (url: string, options: PairingOptions) => FakeMachine }>({
  hosts: async ({ browserName: _ }, use) => {
    const processes: ChildProcess[] = []
    const closers: (() => void)[] = []
    const stateDirectories: string[] = []
    const newStateDirectory = () => {
      const directory = mkdtempSync(join(tmpdir(), 'spyria-test-host-'))
      stateDirectories.push(directory)
      return directory
    }
    await use({
      newStateDirectory,
      start: (url, stateDirectory = newStateDirectory()) => {
        const child = spawn('bun', [hostProgram, url], {
          env: { ...process.env, SPYRIA_HOST_STATE_DIR: stateDirectory, SPYRIA_DEPLOYMENT: 'spyria-test-e2e' },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        processes.push(child)
        let output = ''
        const collect = (chunk: Buffer) => {
          output += chunk.toString()
        }
        child.stdout?.on('data', collect)
        child.stderr?.on('data', collect)
        const exited = new Promise<number | null>((resolve) => child.on('exit', resolve))
        return {
          output: () => output,
          exited,
          stop: async () => {
            if (child.exitCode !== null || child.signalCode !== null) return
            child.kill('SIGTERM')
            await exited
          },
        }
      },
      fake: (url, system, { updateRefusal, ...versions } = {}) => {
        const { close, closed, updateRequests, finishUpdate } = connectFakeHostSocket(url, {
          updateRefusal,
          hello: {
            ...fakeHostVersions,
            ...versions,
            system: {
              cpus: 4,
              memoryBytes: 8 * gibibyte,
              dockerVersion: '29.0.0',
              rootless: false,
              cgroupDriver: 'systemd',
              limitsEnforced: true,
              ...system,
            },
          },
        })
        closers.push(close)
        return { closed, updateRequests, finishUpdate }
      },
    })
    for (const close of closers) close()
    for (const child of processes) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    for (const directory of stateDirectories) rmSync(directory, { recursive: true, force: true })
  },
  pair: async ({ browserName: _ }, use) => {
    const closers: (() => void)[] = []
    await use((url, { personal, signedIn, outdated = false }) => {
      const { close, send, closed } = connectFakeHostSocket(url, {
        answersCommands: true,
        hello: {
          personal,
          signedIn,
          ...(outdated ? {} : fakeHostVersions),
          system: {
            cpus: 8,
            memoryBytes: 16 * gibibyte,
            dockerVersion: '29.0.0',
            rootless: false,
            cgroupDriver: 'cgroupfs',
            limitsEnforced: true,
          },
        },
      })
      closers.push(close)
      return {
        heartbeat: (heartbeatSignedIn) =>
          send({ type: 'heartbeat', memoryFreeBytes: 8 * gibibyte, running: 0, signedIn: heartbeatSignedIn }),
        closed,
        disconnect: close,
      }
    })
    for (const close of closers) close()
  },
})
