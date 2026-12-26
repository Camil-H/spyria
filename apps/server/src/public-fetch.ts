import type { LookupAddress, LookupOptions } from 'node:dns'
import { lookup } from 'node:dns/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'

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

const requestOfProtocol = { 'http:': httpRequest, 'https:': httpsRequest } as const
const nullBodyStatuses = new Set([204, 205, 304])

const notPublic = () => new Error('A tool server address must be public')

type AddressResolver = (hostname: string, family: LookupOptions['family']) => Promise<LookupAddress[]>
type AddressPolicy = { resolveAddresses: AddressResolver; isPrivate: (address: string) => boolean }

const lookupThrough =
  ({ resolveAddresses, isPrivate }: AddressPolicy): LookupFunction =>
  (hostname, options, callback) => {
    resolveAddresses(hostname, options.family).then(
      (entries) => {
        const [first] = entries
        if (!first || entries.some((entry) => isPrivate(entry.address)))
          return callback(Object.assign(notPublic(), { code: 'ENOTFOUND' }), '', 4)
        if (options.all) return callback(null, entries)
        callback(null, first.address, first.family)
      },
      (error: NodeJS.ErrnoException) => callback(error, '', 4),
    )
  }

const streamOf = (answer: IncomingMessage) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      answer.on('data', (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)))
      answer.on('end', () => controller.close())
      answer.on('error', (error) => controller.error(error))
    },
    cancel: () => {
      answer.destroy()
    },
  })

const responseOf = (answer: IncomingMessage) => {
  const headers = new Headers()
  for (let index = 0; index < answer.rawHeaders.length; index += 2)
    headers.append(answer.rawHeaders[index] ?? '', answer.rawHeaders[index + 1] ?? '')
  const status = answer.statusCode ?? 502
  const body = nullBodyStatuses.has(status) ? null : streamOf(answer)
  if (!body) answer.resume()
  return new Response(body, { status, statusText: answer.statusMessage, headers })
}

export const fetchFromPublicAddresses = (policy: AddressPolicy) => {
  const lookupChecked = lookupThrough(policy)
  return async (address: string, init: RequestInit) => {
    const url = new URL(address)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw notPublic()
    const hostname = url.hostname.replace(/^\[|\]$/g, '')
    if (isIP(hostname) && policy.isPrivate(hostname)) throw notPublic()
    const body = init.body == null ? undefined : Buffer.from(await new Response(init.body).arrayBuffer())
    return new Promise<Response>((resolve, reject) => {
      const outgoing = requestOfProtocol[url.protocol as keyof typeof requestOfProtocol](
        url,
        {
          method: init.method ?? 'GET',
          headers: Object.fromEntries(new Headers(init.headers)),
          lookup: lookupChecked,
          signal: init.signal ?? undefined,
        },
        (answer) => {
          try {
            resolve(responseOf(answer))
          } catch (error) {
            answer.destroy()
            reject(error)
          }
        },
      )
      outgoing.on('upgrade', (_answer, socket) => {
        socket.destroy()
        reject(new Error('The tool server switched to another protocol'))
      })
      outgoing.on('error', (error) => reject(error.message === notPublic().message ? notPublic() : error))
      outgoing.end(body)
    })
  }
}

export const publicOnlyFetch = fetchFromPublicAddresses({
  resolveAddresses: (hostname, family) => lookup(hostname, { all: true, family }),
  isPrivate: isPrivateAddress,
})
