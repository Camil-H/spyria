export const minimumHostProtocol = 5
export const firstSelfUpdatingProtocol = 6

type Versioned = {
  status: 'waiting' | 'online' | 'offline' | 'expired'
  hostVersion: string | null
  protocolVersion: number
}

export const isHostOutOfDate = (protocolVersion: number, minimumProtocol = minimumHostProtocol) =>
  protocolVersion < minimumProtocol

export const helloOutcomeOf = (
  { protocolVersion, updatesItself = false }: { protocolVersion: number; updatesItself?: boolean },
  minimumProtocol = minimumHostProtocol,
) => {
  if (!isHostOutOfDate(protocolVersion, minimumProtocol)) return 'accepted'
  return protocolVersion >= firstSelfUpdatingProtocol && updatesItself ? 'outdated' : 'refused'
}

export const updatesItself = (host: { protocolVersion: number; capacity: { updatesItself?: boolean } | null }) =>
  host.protocolVersion >= firstSelfUpdatingProtocol && host.capacity?.updatesItself === true

export const hostUpdateOf = (host: Versioned, serverVersion: string) => {
  if (host.status === 'waiting' || host.status === 'expired') return undefined
  if (isHostOutOfDate(host.protocolVersion)) return 'needed'
  return host.hostVersion === null || host.hostVersion === serverVersion ? undefined : 'available'
}
