const failedStartupsKey = 'spyria.failed-startups'

type StorageOf = () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export const countFailedStartup = (storageOf: StorageOf = () => sessionStorage) => {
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
