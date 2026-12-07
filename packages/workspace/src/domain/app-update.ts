export const reloadLoopMilliseconds = 30_000

export type AfterFailedAppFile = 'reload' | 'tell_to_reload' | 'leave_to_offline_handling'

export const afterFailedAppFile = ({
  isOnline,
  lastReloadAt,
  now,
}: {
  isOnline: boolean
  lastReloadAt: number | undefined
  now: number
}): AfterFailedAppFile => {
  if (!isOnline) return 'leave_to_offline_handling'
  if (lastReloadAt !== undefined && now - lastReloadAt < reloadLoopMilliseconds) return 'tell_to_reload'
  return 'reload'
}
