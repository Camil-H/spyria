import type { UpgradeRequest } from './upgrade-requests.ts'

export type UpgradeStatus = {
  state: 'running' | 'succeeded' | 'failed'
  from: string
  to: string
  message?: string
  at: string
}

export type UpgradeRun = { state: UpgradeStatus['state']; at: string; message?: string }

export type UpgradeObservation = {
  isAvailable: boolean
  isRunning: boolean
  runSinceRequest: UpgradeRun | null
  lastUpgrade: UpgradeStatus | null
  unseenRunMessage: string
}

export type Upgrader = {
  kind: 'compose' | 'cloud'
  observe: (request: UpgradeRequest | undefined) => Promise<UpgradeObservation>
  start: (version: string) => Promise<void>
}
