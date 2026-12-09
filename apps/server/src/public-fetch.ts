import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'

const privateAddresses = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['224.0.0.0', 3],
] as const)
  privateAddresses.addSubnet(network, prefix, 'ipv4')
for (const [network, prefix] of [
  ['::', 127],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const)
  privateAddresses.addSubnet(network, prefix, 'ipv6')

export const isPrivateAddress = (address: string) =>
  privateAddresses.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4')

export const publicOnlyFetch = async (address: string, init: RequestInit) => {
  const hostname = new URL(address).hostname.replace(/^\[|\]$/g, '')
  const resolved = isIP(hostname) ? [{ address: hostname }] : await lookup(hostname, { all: true })
  if (resolved.some((entry) => isPrivateAddress(entry.address))) throw new Error('A tool server address must be public')
  return fetch(address, { ...init, redirect: 'manual' })
}
