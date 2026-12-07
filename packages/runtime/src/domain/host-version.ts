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

export const updateMessageOf = (
  host: Pick<Versioned, 'status' | 'hostVersion' | 'protocolVersion'>,
  update: 'needed' | 'available',
  serverVersion: string,
) => {
  if (update === 'available')
    return canUpdateFromSpyria(host)
      ? `This host runs ${host.hostVersion} and Spyria is ${serverVersion}. Updating keeps its sign-ins and token.`
      : `This host runs ${host.hostVersion} and Spyria is ${serverVersion}. To update it, run this on that machine; its sign-ins and token are kept:`
  if (canUpdateFromSpyria(host))
    return 'This host is too old for this Spyria and takes no work until it is updated. Updating keeps its sign-ins and token.'
  if (host.protocolVersion >= selfUpdateProtocol)
    return 'This host is too old for this Spyria and takes no work until it is updated. Update it from here once it is back online, or run this on that machine; its sign-ins and token are kept:'
  return 'This host is too old for this Spyria and is refused until it is updated. Run this on that machine; its sign-ins and token are kept:'
}

const countOf = (count: number, singular: string, plural: string) => `${count} ${count === 1 ? singular : plural}`

export const runtimeHostsStatusOf = (hosts: readonly { status: string; protocolVersion: number }[]) => {
  const label = countOf(hosts.length, 'runtime host', 'runtime hosts')
  if (hosts.length === 0) return { label, tone: 'off' as const }
  const notConnectedCount = hosts.filter((host) => host.status !== 'online').length
  const needsUpdateCount = hosts.filter(
    (host) => host.status === 'online' && isHostOutOfDate(host.protocolVersion),
  ).length
  const attention = [
    notConnectedCount > 0 && `${notConnectedCount} not connected`,
    needsUpdateCount > 0 && `${countOf(needsUpdateCount, 'needs', 'need')} an update`,
  ].filter((part) => part !== false)
  return attention.length === 0
    ? { label, tone: 'ok' as const }
    : { label: [label, ...attention].join(' · '), tone: 'attention' as const }
}
