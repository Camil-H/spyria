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
  | { action: 'start' | 'stop' | 'remove'; machineId: string }
  | { action: 'resize'; machineId: string; size: MachineSize }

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
      const machineId = `machine-${request.hostId}`
      states.set(machineId, 'running')
      return { machineId }
    },
    start: async (machineId) => {
      calls.push({ action: 'start', machineId })
      refusedIfSet('start')
      states.set(machineId, 'running')
    },
    stop: async (machineId) => {
      calls.push({ action: 'stop', machineId })
      refusedIfSet('stop')
      states.set(machineId, 'stopped')
    },
    resize: async (machineId, size) => {
      calls.push({ action: 'resize', machineId, size })
      refusedIfSet('resize')
    },
    remove: async (machineId) => {
      calls.push({ action: 'remove', machineId })
      refusedIfSet('remove')
      states.delete(machineId)
    },
    stateOf: async (machineId) => states.get(machineId) ?? 'missing',
  }
  return {
    machineCloud,
    calls,
    states,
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
