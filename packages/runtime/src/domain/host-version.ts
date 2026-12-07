export const minimumHostProtocol = 5
export const selfUpdateProtocol = 6

type Versioned = {
  status: 'waiting' | 'online' | 'offline' | 'expired'
  hostVersion: string | null
  protocolVersion: number
}
type Reachable = Pick<Versioned, 'status' | 'protocolVersion'> & { capacity: { awaitsUpdate?: boolean } | null }

export const isHostOutOfDate = (protocolVersion: number, minimumProtocol = minimumHostProtocol) =>
  protocolVersion < minimumProtocol

export const helloOutcomeOf = (protocolVersion: number, minimumProtocol = minimumHostProtocol) => {
  if (!isHostOutOfDate(protocolVersion, minimumProtocol)) return 'accepted'
  return protocolVersion >= selfUpdateProtocol ? 'awaits_update' : 'refused'
}

export const hostUpdateOf = (host: Versioned, serverVersion: string) => {
  if (host.status === 'waiting' || host.status === 'expired') return undefined
  if (isHostOutOfDate(host.protocolVersion)) return 'needed'
  return host.hostVersion === null || host.hostVersion === serverVersion ? undefined : 'available'
}

export const isReachableForUpdate = (host: Reachable) =>
  host.status === 'online' || host.capacity?.awaitsUpdate === true

export const canUpdateFromSpyria = (host: Reachable) =>
  isReachableForUpdate(host) && host.protocolVersion >= selfUpdateProtocol
