export type SpyriaUpgradeStatus = {
  state: 'running' | 'succeeded' | 'failed'
  from: string
  to: string
  message?: string
  at: string
}

export type SpyriaVersionView = {
  version: string
  latest: { version: string; notesUrl: string } | null
  isUpgradeAvailable: boolean
  upgrader: 'compose' | 'cloud' | null
  upgrade: SpyriaUpgradeStatus | null
}
