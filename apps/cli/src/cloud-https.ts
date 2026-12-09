import { Resolver } from 'node:dns/promises'
import { say } from './terminal.ts'

export type DnsRecord = { name: string; type: string; value: string }

export type PublicDns = {
  cname: (name: string) => Promise<string[]>
  txt: (name: string) => Promise<string[]>
  ipv4: (name: string) => Promise<string[]>
}

export type Clock = { now: () => number; sleep: (milliseconds: number) => Promise<void> }

const publicResolver = () => {
  const resolver = new Resolver({ timeout: 5000, tries: 2 })
  resolver.setServers(['1.1.1.1', '8.8.8.8'])
  return resolver
}
const noneOnFailure = (lookup: Promise<string[]>) => lookup.catch((): string[] => [])

export const publicDns: PublicDns = {
  cname: (name) => noneOnFailure(publicResolver().resolveCname(name)),
  txt: (name) =>
    noneOnFailure(
      publicResolver()
        .resolveTxt(name)
        .then((records) => records.map((parts) => parts.join(''))),
    ),
  ipv4: (name) => noneOnFailure(publicResolver().resolve4(name)),
}

export const realClock: Clock = { now: Date.now, sleep: (milliseconds) => Bun.sleep(milliseconds) }

const hostOf = (name: string) => name.toLowerCase().replace(/\.$/, '')

export const isPublished = async (record: DnsRecord, dns: PublicDns) => {
  if (record.type === 'TXT') return (await dns.txt(record.name)).includes(record.value)
  if (record.type === 'A') return (await dns.ipv4(record.name)).includes(record.value)
  if ((await dns.cname(record.name)).map(hostOf).includes(hostOf(record.value))) return true
  const [addresses, targetAddresses] = await Promise.all([dns.ipv4(record.name), dns.ipv4(record.value)])
  return addresses.some((address) => targetAddresses.includes(address))
}

export const waitUntil = async (isDone: () => Promise<boolean>, limit: number, interval: number, clock: Clock) => {
  const deadline = clock.now() + limit
  while (!(await isDone())) {
    if (clock.now() >= deadline) return false
    await clock.sleep(interval)
  }
  return true
}

export const servesHttps = (hostname: string) =>
  fetch(`https://${hostname}/health/live`, { signal: AbortSignal.timeout(10_000) })
    .then((response) => response.ok)
    .catch(() => false)

export const hasWorkspace = (hostname: string) =>
  fetch(`https://${hostname}/auth/mode`, { signal: AbortSignal.timeout(10_000) })
    .then(
      async (response) => response.ok && ((await response.json()) as { isBeingSetUp?: unknown }).isBeingSetUp === false,
    )
    .catch(() => false)

export type HttpsSteps = {
  hostname: string
  setupCommand: string
  records: DnsRecord[]
  needsBinding: boolean
  bindHostname: () => void
  certificateCommand: () => string
  runCertificateCommand: (command: string[]) => boolean
  setupLink: () => string
  openSetupLink: (link: string) => void
  dns?: PublicDns
  isServed?: (hostname: string) => Promise<boolean>
  isWorkspaceCreated?: (hostname: string) => Promise<boolean>
  clock?: Clock
  log?: (line: string) => void
}

export const recordsWait = 30 * 60_000
export const httpsWait = 60 * 60_000
const recordsInterval = 15_000
const httpsInterval = 20_000

export const recordLinesOf = (records: DnsRecord[]) =>
  records.map((record) => `  ${record.name} ${record.type} ${record.value}`)

export const finishHttps = async ({
  hostname,
  setupCommand,
  records,
  needsBinding,
  bindHostname,
  certificateCommand,
  runCertificateCommand,
  setupLink,
  openSetupLink,
  dns = publicDns,
  isServed = servesHttps,
  isWorkspaceCreated = hasWorkspace,
  clock = realClock,
  log = say.step,
}: HttpsSteps) => {
  if (records.length > 0) {
    log(
      [
        'Create these DNS records at the DNS provider of the hostname, as DNS only (not proxied, in Cloudflare), and keep them as long as Spyria runs: the certificate is issued, and renewed, only while they point straight at Spyria.',
        ...recordLinesOf(records),
        `Waiting for them in public DNS, up to ${recordsWait / 60_000} minutes. Ctrl-C stops; ${setupCommand} picks up from here.`,
      ].join('\n'),
    )
    const arePublished = () =>
      Promise.all(records.map((record) => isPublished(record, dns))).then((found) => found.every(Boolean))
    if (!(await waitUntil(arePublished, recordsWait, recordsInterval, clock))) {
      log(`The records are not in public DNS yet: check their names and values, then run ${setupCommand} again.`)
      return false
    }
    log('The DNS records are in public DNS.')
  }
  if (needsBinding) {
    log('Binding the hostname to Spyria, which can take a few minutes.')
    bindHostname()
  }
  if (!(await isServed(hostname))) {
    const command = certificateCommand()
    if (command) {
      log('Binding the managed certificate of the hostname.')
      if (!runCertificateCommand(command.split(' ')))
        throw new Error(`Binding the certificate failed: fix the cause shown above and run ${setupCommand} again`)
    }
    log(
      `Waiting for https://${hostname} to answer, up to ${httpsWait / 60_000} minutes while the managed certificate is issued.`,
    )
    if (!(await waitUntil(() => isServed(hostname), httpsWait, httpsInterval, clock))) {
      log(`https://${hostname} does not answer yet: run ${setupCommand} again later; it picks up from here.`)
      return false
    }
  }
  if (await isWorkspaceCreated(hostname)) {
    log(
      `Spyria answers at https://${hostname}. Its first workspace exists already, so the setup link is spent: sign in there.`,
    )
    return true
  }
  const link = setupLink()
  log(
    `Spyria answers at https://${hostname}. Create the first workspace from this setup link, which works once: ${link}`,
  )
  openSetupLink(link)
  return true
}
