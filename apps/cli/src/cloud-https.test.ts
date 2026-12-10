import { expect, test } from 'bun:test'
import { type Clock, type DnsRecord, finishHttps, type HttpsSteps, isPublished, type PublicDns } from './cloud-https.ts'

const azureRecords: DnsRecord[] = [
  { name: 'spyria.example.com', type: 'CNAME', value: 'spyria-server.happy.centralus.azurecontainerapps.io' },
  { name: 'asuid.spyria.example.com', type: 'TXT', value: 'ABC123' },
]

const dnsOf = (answers: Record<string, string[]>): PublicDns => ({
  cname: async (name) => answers[`CNAME ${name}`] ?? [],
  txt: async (name) => answers[`TXT ${name}`] ?? [],
  ipv4: async (name) => answers[`A ${name}`] ?? [],
})

const fakeClock = (): Clock & { elapsed: () => number } => {
  let now = 0
  return {
    now: () => now,
    sleep: async (milliseconds) => {
      now += milliseconds
    },
    elapsed: () => now,
  }
}

const stepsOf = (overrides: Partial<HttpsSteps>) => {
  const happened: string[] = []
  const steps: HttpsSteps = {
    hostname: 'spyria.example.com',
    setupCommand: 'spyria setup --cloud azure',
    records: azureRecords,
    needsBinding: true,
    bindHostname: () => void happened.push('bind'),
    certificateCommand: () =>
      'az containerapp hostname bind --name spyria-server --hostname spyria.example.com --certificate spyria-example-com',
    runCertificateCommand: (command) => happened.push(`certificate ${command.join(' ')}`) > 0,
    setupLink: () => 'https://spyria.example.com/setup?token=one-time',
    openSetupLink: (link) => void happened.push(`open ${link}`),
    dns: dnsOf({
      'CNAME spyria.example.com': ['spyria-server.happy.centralus.azurecontainerapps.io.'],
      'TXT asuid.spyria.example.com': ['ABC123'],
    }),
    isServed: async () =>
      happened.includes(
        'certificate az containerapp hostname bind --name spyria-server --hostname spyria.example.com --certificate spyria-example-com',
      ),
    isWorkspaceCreated: async () => false,
    clock: fakeClock(),
    log: () => undefined,
    ...overrides,
  }
  return { steps, happened }
}

test('once the records are in public DNS, setup binds the hostname and its certificate, waits for HTTPS and opens the setup link', async () => {
  let lookups = 0
  const clock = fakeClock()
  const published = dnsOf({
    'CNAME spyria.example.com': ['spyria-server.happy.centralus.azurecontainerapps.io.'],
    'TXT asuid.spyria.example.com': ['ABC123'],
  })
  const { steps, happened } = stepsOf({
    clock,
    dns: { ...published, txt: async (name) => (++lookups > 2 ? published.txt(name) : []) },
  })
  expect(await finishHttps(steps)).toBe(true)
  expect(happened).toEqual([
    'bind',
    'certificate az containerapp hostname bind --name spyria-server --hostname spyria.example.com --certificate spyria-example-com',
    'open https://spyria.example.com/setup?token=one-time',
  ])
  expect(clock.elapsed()).toBe(10_000)
})

test('records that never reach public DNS stop setup before anything is bound, and say to run it again', async () => {
  const clock = fakeClock()
  const lines: string[] = []
  const { steps, happened } = stepsOf({ clock, dns: dnsOf({}), log: (line) => void lines.push(line) })
  expect(await finishHttps(steps)).toBe(false)
  expect(happened).toEqual([])
  expect(clock.elapsed()).toBeGreaterThanOrEqual(30 * 60_000)
  expect(lines[0]).toContain('keep them as long as Spyria runs')
  expect(lines[0]).toContain('  asuid.spyria.example.com TXT ABC123')
  expect(lines.at(-1)).toBe(
    'The records are not in public DNS yet: check their names and values, then run spyria setup --cloud azure again.',
  )
})

test('a CNAME flattened into addresses counts when it reaches the target, and a proxied one does not', async () => {
  const record = azureRecords[0] as DnsRecord
  const flattened = dnsOf({ 'A spyria.example.com': ['20.1.2.3'], [`A ${record.value}`]: ['20.1.2.3'] })
  const proxied = dnsOf({ 'A spyria.example.com': ['104.21.18.188'], [`A ${record.value}`]: ['20.1.2.3'] })
  expect(await isPublished(record, flattened)).toBe(true)
  expect(await isPublished(record, proxied)).toBe(false)
  expect(
    await isPublished(
      { name: 'spyria.example.com', type: 'A', value: '34.1.2.3' },
      dnsOf({ 'A spyria.example.com': ['34.1.2.3'] }),
    ),
  ).toBe(true)
})

test('a deployment that already answers over HTTPS runs no certificate command, and one without records or certificate command only waits for HTTPS', async () => {
  const served = stepsOf({ needsBinding: false, isServed: async () => true })
  expect(await finishHttps(served.steps)).toBe(true)
  expect(served.happened).toEqual(['open https://spyria.example.com/setup?token=one-time'])

  let checks = 0
  const google = stepsOf({
    records: [],
    needsBinding: false,
    certificateCommand: () => '',
    isServed: async () => ++checks > 3,
  })
  expect(await finishHttps(google.steps)).toBe(true)
  expect(google.happened).toEqual(['open https://spyria.example.com/setup?token=one-time'])
})

test('a certificate command that fails stops setup with the step to run again', async () => {
  const { steps } = stepsOf({ runCertificateCommand: () => false })
  const failure = await finishHttps(steps).catch((error: unknown) => error)
  expect(String(failure)).toContain('Binding the certificate failed')
})

test('on AWS, the records are the hostname and the certificate validation CNAME, and binding waits for them before HTTPS', async () => {
  const awsRecords: DnsRecord[] = [
    { name: 'spyria.example.com', type: 'CNAME', value: 'spyria-123.eu-west-1.elb.amazonaws.com' },
    { name: '_abc.spyria.example.com', type: 'CNAME', value: '_xyz.acm-validations.aws' },
  ]
  let isBound = false
  const { steps, happened } = stepsOf({
    setupCommand: 'spyria setup --cloud aws',
    records: awsRecords,
    bindHostname: () => {
      isBound = true
      happened.push('bind')
    },
    certificateCommand: () => '',
    dns: dnsOf({
      'CNAME spyria.example.com': ['spyria-123.eu-west-1.elb.amazonaws.com'],
      'CNAME _abc.spyria.example.com': ['_xyz.acm-validations.aws.'],
    }),
    isServed: async () => isBound,
  })
  expect(await finishHttps(steps)).toBe(true)
  expect(happened).toEqual(['bind', 'open https://spyria.example.com/setup?token=one-time'])
})

test('run again once the first workspace exists, setup prints the address instead of the spent setup link', async () => {
  const lines: string[] = []
  const { steps, happened } = stepsOf({
    needsBinding: false,
    isServed: async () => true,
    isWorkspaceCreated: async () => true,
    log: (line) => void lines.push(line),
  })
  expect(await finishHttps(steps)).toBe(true)
  expect(happened).toEqual([])
  expect(lines.at(-1)).toBe(
    'Spyria answers at https://spyria.example.com. Its first workspace exists already, so the setup link is spent: sign in there.',
  )
})

test('the DNS records and HTTPS share one 30-minute wait, so time spent on the records shortens the wait for HTTPS', async () => {
  const clock = fakeClock()
  const published = dnsOf({
    'CNAME spyria.example.com': ['spyria-server.happy.centralus.azurecontainerapps.io.'],
    'TXT asuid.spyria.example.com': ['ABC123'],
  })
  const lines: string[] = []
  const { steps } = stepsOf({
    clock,
    dns: { ...published, txt: async (name) => (clock.now() >= 20 * 60_000 ? published.txt(name) : []) },
    isServed: async () => false,
    log: (line) => void lines.push(line),
  })
  expect(await finishHttps(steps)).toBe(false)
  expect(clock.elapsed()).toBe(30 * 60_000)
  expect(lines.at(-1)).toBe(
    'https://spyria.example.com does not answer yet: run spyria setup --cloud azure again later; it picks up from here.',
  )
})
