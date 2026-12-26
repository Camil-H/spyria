import type { UpgradeRequest } from './upgrade-requests.ts'

export type UpgradeStatus = {
  state: 'running' | 'succeeded' | 'failed'
  from: string
  to: string
  message?: string
  at: string
}

export type Upgrader = {
  kind: 'compose' | 'cloud'
  status: (
    latestRequest: UpgradeRequest | undefined,
  ) => Promise<{ isAvailable: boolean; upgrade: UpgradeStatus | null }>
  start: (version: string, request: UpgradeRequest, options: { isLate: boolean }) => Promise<'sent' | 'not sent'>
}
