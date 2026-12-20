import type { RuntimeHostId } from '@spyria/kernel'
import {
  type CreatedHostSettings,
  type MachineCloud,
  type MachinePowerState,
  MachineRefused,
  type MachineRequest,
  type MachineSize,
} from '@spyria/runtime/server'
import { claimCodeOfCreatedHosts } from '../machines/created-host-settings.ts'
import { testAuthSettings } from './testing.ts'

type MachineCall =
  | { action: 'create'; request: MachineRequest }
  | { action: 'start' | 'stop' | 'remove'; hostId: RuntimeHostId }
  | { action: 'resize'; hostId: RuntimeHostId; size: MachineSize }

export const createFakeMachineCloud = () => {
  const calls: MachineCall[] = []
  const states = new Map<string, MachinePowerState>()
  const refusals = new Map<MachineCall['action'], string>()
  let whileCreating: (() => Promise<unknown>) | undefined
  const refusedIfSet = (action: MachineCall['action']) => {
    const reason = refusals.get(action)
    if (reason) throw new MachineRefused(reason)
  }
  const machineCloud: MachineCloud = {
    create: async (request) => {
      calls.push({ action: 'create', request })
      refusedIfSet('create')
      await whileCreating?.()
      if (!states.has(request.hostId)) states.set(request.hostId, 'running')
    },
    start: async (hostId) => {
      calls.push({ action: 'start', hostId })
      refusedIfSet('start')
      if (states.has(hostId)) states.set(hostId, 'running')
    },
    stop: async (hostId) => {
      calls.push({ action: 'stop', hostId })
      refusedIfSet('stop')
      if (states.has(hostId)) states.set(hostId, 'stopped')
    },
    resize: async (hostId, size) => {
      calls.push({ action: 'resize', hostId, size })
      refusedIfSet('resize')
    },
    remove: async (hostId) => {
      calls.push({ action: 'remove', hostId })
      refusedIfSet('remove')
      states.delete(hostId)
    },
    stateOf: async (hostId) => states.get(hostId) ?? 'missing',
  }
  return {
    machineCloud,
    calls,
    states,
    actionsOn: (hostId: RuntimeHostId) =>
      calls
        .filter((call) => (call.action === 'create' ? call.request.hostId : call.hostId) === hostId)
        .map(({ action }) => action),
    refuse: (action: MachineCall['action'], reason: string) => refusals.set(action, reason),
    allow: (action: MachineCall['action']) => refusals.delete(action),
    whileCreating: (work: () => Promise<unknown>) => {
      whileCreating = work
    },
    reset: () => {
      calls.splice(0)
      states.clear()
      refusals.clear()
      whileCreating = undefined
    },
  }
}

export const createdHostSettingsFor = (machineCloud: MachineCloud, createdHostLimit = 1): CreatedHostSettings => ({
  machineCloud,
  createdHostLimit,
  origin: testAuthSettings.appOrigin,
  claimCodeOf: claimCodeOfCreatedHosts(testAuthSettings.tokenSecret),
  pollMilliseconds: 1,
})
