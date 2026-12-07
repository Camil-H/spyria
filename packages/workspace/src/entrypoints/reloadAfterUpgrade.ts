import { afterFailedAppFile } from '../domain/app-update.ts'

const lastReloadKey = 'spyria.reloaded-after-upgrade-at'
let isReloading = false

const lastReloadAt = () => {
  try {
    return Number(sessionStorage.getItem(lastReloadKey)) || undefined
  } catch {
    return undefined
  }
}
const rememberReload = () => {
  try {
    sessionStorage.setItem(lastReloadKey, String(Date.now()))
    return true
  } catch {
    return false
  }
}

export const reloadOnceWhenAppFileIsGone = (failedLoad: Event, tellToReload: () => void) => {
  if (isReloading) {
    failedLoad.preventDefault()
    return
  }
  const next = afterFailedAppFile({ isOnline: navigator.onLine, lastReloadAt: lastReloadAt(), now: Date.now() })
  if (next === 'leave_to_offline_handling') return
  if (next === 'reload' && rememberReload()) {
    isReloading = true
    failedLoad.preventDefault()
    location.reload()
    return
  }
  tellToReload()
}
