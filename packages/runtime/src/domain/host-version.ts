import { minimumHostProtocol, selfUpdateProtocol } from '@spyria/kernel'

export { minimumHostProtocol, selfUpdateProtocol }

type Versioned = {
  status: 'waiting' | 'online' | 'offline' | 'expired'
  hostVersion: string | null
  protocolVersion: number
}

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

export const canUpdateFromSpyria = (host: Pick<Versioned, 'status' | 'protocolVersion'>) =>
  host.status === 'online' && host.protocolVersion >= selfUpdateProtocol
