import { reconnectDelayOf } from '@spyria/ui'

const failedStartupsKey = 'spyria.failed-startups'

type StorageOf = () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

const countFailedStartup = (storageOf: StorageOf) => {
  try {
    const storage = storageOf()
    const failedBefore = Number(storage.getItem(failedStartupsKey)) || 0
    storage.setItem(failedStartupsKey, String(failedBefore + 1))
    return failedBefore
  } catch {
    return undefined
  }
}

export const forgetFailedStartups = (storageOf: StorageOf = () => sessionStorage) => {
  try {
    storageOf().removeItem(failedStartupsKey)
  } catch {}
}

export const reloadAfterFailedStartup = ({
  isServerUp,
  storageOf = () => sessionStorage,
  wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  reload = () => location.reload(),
  random = Math.random,
}: {
  isServerUp: () => Promise<boolean>
  storageOf?: StorageOf
  wait?: (milliseconds: number) => Promise<unknown>
  reload?: () => void
  random?: () => number
}) => {
  const failedBefore = countFailedStartup(storageOf)
  if (failedBefore === undefined) return undefined
  return async () => {
    for (let failedChecks = failedBefore; ; failedChecks++) {
      await wait(reconnectDelayOf(failedChecks, random))
      if (await isServerUp()) return reload()
    }
  }
}
