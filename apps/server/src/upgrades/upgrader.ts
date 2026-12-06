export type UpgradeStatus = {
  state: 'running' | 'succeeded' | 'failed'
  from: string
  to: string
  message?: string
  at: string
}

export type Upgrader = {
  kind: 'compose' | 'cloud'
  status: () => Promise<UpgradeStatus | null>
  start: (version: string) => Promise<void>
}
