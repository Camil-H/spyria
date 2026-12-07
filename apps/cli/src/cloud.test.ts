import { afterAll, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type CommandRunner,
  hostUpdateStepsOf,
  isAtLeastTofu110,
  releasedRootModuleOf,
  rootModuleOf,
  setupCloud,
  signInTo,
  tfVariablesFrom,
  tfVariablesOf,
} from './cloud.ts'
import { parseFlags } from './flags.ts'

const folder = mkdtempSync(join(tmpdir(), 'spyria-cloud-'))
afterAll(() => rmSync(folder, { recursive: true, force: true }))

test('the root module uses the modules of the chosen release from GitHub', () => {
  const module = rootModuleOf('aws', '1.2.0')
  expect(module).toMatch(
    /source +=\s"github\.com\/Camil-H\/spyria\/\/deploy\/tofu\/modules\/aws\/control-plane\?ref=v1\.2\.0"/,
  )
  expect(module).toMatch(
    /source +=\s"github\.com\/Camil-H\/spyria\/\/deploy\/tofu\/modules\/aws\/runtime-host\?ref=v1\.2\.0"/,
  )
  expect(module).not.toContain('../../modules')
})

test('variables are written as HCL, quoted safely, empty ones left out', () => {
  const interpolations = ['secret-$', '{x}%{y}-end'].join('')
  expect(tfVariablesOf({ oidc_client_secret: interpolations })).toBe(
    ['oidc_client_secret = "secret-$$', '{x}%%{y}-end"\n'].join(''),
  )
  expect(
    tfVariablesOf({
      hostname: 'spyria.example.com',
      display_name: 'Spyria "Team"',
      oidc_client_secret: '',
      binds_hostname: false,
    }),
  ).toBe('hostname = "spyria.example.com"\ndisplay_name = "Spyria \\"Team\\""\nbinds_hostname = false\n')
})

test('spyria setup --cloud writes the configuration and private variables of the cloud from the answers', async () => {
  await setupCloud(
    parseFlags([
      ...['setup', '--cloud', 'gcp', '--unattended', '--no-start', '--folder', folder, '--version', '1.2.0'],
      ...['--hostname', 'Spyria.Example.com', '--project', 'acme-prod'],
    ]),
    'gcp',
    { environment: {} },
  )
  expect(readFileSync(join(folder, 'main.tf'), 'utf8')).toContain('deploy/tofu/modules/gcp/control-plane?ref=v1.2.0')
  expect(readFileSync(join(folder, 'terraform.tfvars'), 'utf8')).toBe(
    [
      'hostname = "spyria.example.com"',
      'spyria_version = "1.2.0"',
      'size = "small"',
      'project = "acme-prod"',
      'region = "europe-west1"',
      '',
    ].join('\n'),
  )
  expect(statSync(join(folder, 'terraform.tfvars')).mode & 0o777).toBe(0o600)
})

test('the variables file reads back to the answers it was written from', () => {
  const answers = {
    oidc_client_secret: ['secret-$', '{x}%{y}-end'].join(''),
    display_name: 'Spyria "Team"',
    binds_hostname: true,
    dns_zone_name: 'example.com',
  }
  expect(tfVariablesFrom(tfVariablesOf(answers))).toEqual(answers)
})

test('spyria setup --cloud run again with only a new version upgrades and keeps every other answer', async () => {
  const setupGcp = (extra: string[], environment = {}) =>
    setupCloud(
      parseFlags(['setup', '--cloud', 'gcp', '--unattended', '--no-start', '--folder', folder, ...extra]),
      'gcp',
      { environment },
    )
  await setupGcp([
    ...['--version', '1.2.0', '--hostname', 'spyria.example.com', '--project', 'acme-prod'],
    ...['--size', 'medium', '--region', 'europe-north1', '--dns-zone', 'example'],
  ])
  const before = tfVariablesFrom(readFileSync(join(folder, 'terraform.tfvars'), 'utf8'))
  await setupGcp(['--version', '1.3.0'])
  expect(tfVariablesFrom(readFileSync(join(folder, 'terraform.tfvars'), 'utf8'))).toEqual({
    ...before,
    spyria_version: '1.3.0',
  })
  expect(readFileSync(join(folder, 'main.tf'), 'utf8')).toContain('deploy/tofu/modules/gcp/control-plane?ref=v1.3.0')
})

test('the variables file is read after tofu fmt aligned it, with comments, and keeps variables setup does not ask', () => {
  const formatted = [
    '# Spyria on GCP',
    'hostname       = "spyria.example.com" # the public name',
    'spyria_version = "1.2.0"',
    'binds_hostname = false',
    'runtime_hosts  = 2',
    '',
  ].join('\n')
  expect(tfVariablesFrom(formatted)).toEqual({
    hostname: 'spyria.example.com',
    spyria_version: '1.2.0',
    binds_hostname: false,
    runtime_hosts: 2,
  })
  const unreadable = () => tfVariablesFrom('hostname = "a"\noidc_client_secret = <<EOT\nsecret\nEOT\n')
  expect(unreadable).toThrow(
    'Line 2 of terraform.tfvars is not a text, number, true or false, or list of texts on one line: fix it, then run this again',
  )
})

test('run again by hand, empty keeps an answer and - removes it', async () => {
  const azureFolder = mkdtempSync(join(tmpdir(), 'spyria-cloud-'))
  const questions: string[] = []
  const answersByQuestion: [string, string][] = []
  const originalPrompt = globalThis.prompt
  globalThis.prompt = (question?: string) => {
    questions.push(question ?? '')
    return answersByQuestion.find(([start]) => question?.startsWith(start))?.[1] ?? ''
  }
  try {
    const setupAzure = (extra: string[] = []) =>
      setupCloud(parseFlags(['setup', '--cloud', 'azure', '--no-start', '--folder', azureFolder, ...extra]), 'azure', {
        environment: {},
      })
    await setupAzure([
      ...['--version', '1.2.0', '--hostname', 'spyria.example.com', '--subscription', 'subscription-1'],
      ...['--dns-zone', 'example.com', '--dns-zone-resource-group', 'dns'],
    ])
    const saved = () => tfVariablesFrom(readFileSync(join(azureFolder, 'terraform.tfvars'), 'utf8'))
    expect(saved()).toMatchObject({ dns_zone_name: 'example.com', binds_hostname: true })

    await setupAzure()
    expect(questions).toContain('Azure DNS zone of the hostname, for example example.com (- removes it) [example.com]')
    expect(saved()).toMatchObject({ dns_zone_name: 'example.com', dns_zone_resource_group: 'dns' })

    answersByQuestion.push(['Azure DNS zone', '-'])
    await setupAzure()
    const removed = saved()
    expect(removed.dns_zone_name).toBeUndefined()
    expect(removed.dns_zone_resource_group).toBeUndefined()
    expect(removed.binds_hostname).toBe(false)
    expect(removed.hostname).toBe('spyria.example.com')
  } finally {
    globalThis.prompt = originalPrompt
    rmSync(azureFolder, { recursive: true, force: true })
  }
})

test('on AWS, setup asks for an ACM certificate only when no Route 53 zone is given, since the module makes one in the zone', async () => {
  const awsFolder = mkdtempSync(join(tmpdir(), 'spyria-cloud-'))
  const questions: string[] = []
  const answersByQuestion: [string, string][] = [['Route 53 zone id', 'Z0123456789']]
  const originalPrompt = globalThis.prompt
  globalThis.prompt = (question?: string) => {
    questions.push(question ?? '')
    return answersByQuestion.find(([start]) => question?.startsWith(start))?.[1] ?? ''
  }
  const askedForCertificate = () =>
    questions.some((question) => question.startsWith('ARN of an issued ACM certificate'))
  try {
    const setupAws = () =>
      setupCloud(
        parseFlags([
          ...['setup', '--cloud', 'aws', '--no-start', '--folder', awsFolder],
          ...['--version', '1.2.0', '--hostname', 'spyria.example.com'],
        ]),
        'aws',
        { environment: {} },
      )
    const saved = () => tfVariablesFrom(readFileSync(join(awsFolder, 'terraform.tfvars'), 'utf8'))
    await setupAws()
    expect(askedForCertificate()).toBe(false)
    expect(saved().route53_zone_id).toBe('Z0123456789')
    expect(saved().certificate_arn).toBeUndefined()

    questions.length = 0
    answersByQuestion.unshift(['Route 53 zone id', '-'], ['ARN of an issued ACM certificate', 'arn:aws:acm:x'])
    await setupAws()
    expect(askedForCertificate()).toBe(true)
    expect(saved().route53_zone_id).toBeUndefined()
    expect(saved().certificate_arn).toBe('arn:aws:acm:x')
  } finally {
    globalThis.prompt = originalPrompt
    rmSync(awsFolder, { recursive: true, force: true })
  }
})

test.each(['aws', 'azure', 'gcp'] as const)(
  'on %s, sign-in apps of the whole Spyria added to terraform.tfvars by hand stay through setup and reach the control plane',
  async (cloud) => {
    const cloudFolder = mkdtempSync(join(tmpdir(), 'spyria-cloud-'))
    try {
      const setupAgain = () =>
        setupCloud(
          parseFlags([
            ...['setup', '--cloud', cloud, '--unattended', '--no-start', '--folder', cloudFolder, '--version', '1.2.0'],
            ...['--hostname', 'spyria.example.com', '--project', 'acme-prod', '--subscription', 'subscription-1'],
          ]),
          cloud,
          { environment: {} },
        )
      await setupAgain()
      const variablesFile = join(cloudFolder, 'terraform.tfvars')
      writeFileSync(
        variablesFile,
        `${readFileSync(variablesFile, 'utf8')}google_client_id = "spyria-qa.apps.googleusercontent.com"\ngoogle_client_secret = "google-secret"\n`,
      )
      await setupAgain()
      expect(tfVariablesFrom(readFileSync(variablesFile, 'utf8'))).toMatchObject({
        google_client_id: 'spyria-qa.apps.googleusercontent.com',
        google_client_secret: 'google-secret',
      })
      const rootModule = readFileSync(join(cloudFolder, 'main.tf'), 'utf8')
      for (const input of [
        'google_client_id',
        'google_client_secret',
        'microsoft_client_id',
        'microsoft_client_secret',
      ])
        expect(rootModule).toMatch(new RegExp(`\\n\\s+${input}\\s+= var\\.${input}\\n`))
    } finally {
      rmSync(cloudFolder, { recursive: true, force: true })
    }
  },
)

test('the variables file is read with Windows line endings and names with dashes', () => {
  expect(tfVariablesFrom('# saved on Windows\r\nhostname = "spyria.example.com"\r\nmy-own_name = "kept"\r\n')).toEqual({
    hostname: 'spyria.example.com',
    'my-own_name': 'kept',
  })
})

test('- never becomes an answer, even with nothing saved, and --bind-hostname takes yes or no only', async () => {
  const freshFolder = mkdtempSync(join(tmpdir(), 'spyria-cloud-'))
  try {
    const setupAzure = (extra: string[], environment = {}) =>
      setupCloud(
        parseFlags([
          ...['setup', '--cloud', 'azure', '--unattended', '--no-start', '--folder', freshFolder, '--version', '1.2.0'],
          ...['--hostname', 'spyria.example.com', '--subscription', 'subscription-1', ...extra],
        ]),
        'azure',
        { environment },
      )
    const saved = () => tfVariablesFrom(readFileSync(join(freshFolder, 'terraform.tfvars'), 'utf8'))
    await setupAzure(['--dns-zone', '-', '--bind-hostname', 'no'])
    expect(saved().dns_zone_name).toBeUndefined()
    expect(saved().binds_hostname).toBe(false)
    await setupAzure(['--bind-hostname', 'yes'])
    expect(saved().binds_hostname).toBe(true)
    expect(await setupAzure(['--bind-hostname', 'false']).catch((error: Error) => error.message)).toBe(
      '--bind-hostname must be yes or no',
    )
  } finally {
    rmSync(freshFolder, { recursive: true, force: true })
  }
})

test('run from inside a cloud configuration without --folder, setup --cloud keeps using that folder', async () => {
  const originalDirectory = process.cwd()
  try {
    process.chdir(folder)
    await setupCloud(
      parseFlags(['setup', '--cloud', 'gcp', '--unattended', '--no-start', '--version', '1.4.0']),
      'gcp',
      {
        environment: {},
      },
    )
    expect(tfVariablesFrom(readFileSync(join(folder, 'terraform.tfvars'), 'utf8')).spyria_version).toBe('1.4.0')
  } finally {
    process.chdir(originalDirectory)
  }
})

test('the configuration folder, where OpenTofu keeps its state with every secret, is readable by its owner only', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'spyria-cloud-'))
  try {
    const existing = join(parent, 'existing')
    const created = join(parent, 'created')
    mkdirSync(existing)
    chmodSync(existing, 0o755)
    for (const target of [existing, created]) {
      await setupCloud(
        parseFlags([
          ...['setup', '--cloud', 'gcp', '--unattended', '--no-start', '--folder', target, '--version', '1.2.0'],
          ...['--hostname', 'spyria.example.com', '--project', 'acme-prod'],
        ]),
        'gcp',
        { environment: {} },
      )
      expect(statSync(target).mode & 0o777).toBe(0o700)
    }
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('setup --cloud marks the folders it makes, and writes only into a new or empty folder or one it marked for the same cloud', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'spyria-cloud-'))
  try {
    const setupIn = (target: string, cloud: 'gcp' | 'aws' = 'gcp') =>
      setupCloud(
        parseFlags([
          ...['setup', '--cloud', cloud, '--unattended', '--no-start', '--folder', target, '--version', '1.2.0'],
          ...['--hostname', 'spyria.example.com', '--project', 'acme-prod', '--certificate-arn', 'arn:aws:acm:x'],
        ]),
        cloud,
        { environment: {} },
      ).catch((error: Error) => error.message)

    const onAws = join(parent, 'aws')
    expect(await setupIn(onAws, 'aws')).toBeUndefined()
    expect(readFileSync(join(onAws, '.spyria-cloud'), 'utf8')).toBe('aws\n')
    const awsRootModule = readFileSync(join(onAws, 'main.tf'), 'utf8')
    expect(await setupIn(onAws)).toBe(`${onAws} holds Spyria on aws: pass --folder with a folder for gcp`)
    expect(readFileSync(join(onAws, 'main.tf'), 'utf8')).toBe(awsRootModule)

    for (const [name, files] of [
      ['opentofu-project', { 'network.tofu': 'resource "x" "y" {}\n' }],
      ['spyria-without-marker', { 'main.tf': rootModuleOf('gcp', '1.2.0') }],
      ['anything', { 'notes.txt': 'mine\n' }],
    ] as const) {
      const unmarked = join(parent, name)
      for (const [file, content] of Object.entries(files)) await Bun.write(join(unmarked, file), content)
      expect(await setupIn(unmarked)).toBe(
        `${unmarked} was not made by spyria setup --cloud: pass --folder with a new or empty folder`,
      )
      expect(readdirSync(unmarked).sort()).toEqual(Object.keys(files).sort())
    }

    const abandoned = join(parent, 'abandoned')
    expect(
      await setupCloud(
        parseFlags([
          'setup',
          '--cloud',
          'aws',
          '--unattended',
          '--no-start',
          '--folder',
          abandoned,
          '--version',
          '1.2.0',
        ]),
        'aws',
        { environment: {} },
      ).catch((error: Error) => error.message),
    ).toBe('--hostname is required')
    expect(readdirSync(abandoned)).toEqual([])
    expect(await setupIn(abandoned)).toBeUndefined()

    const garbled = join(parent, 'garbled')
    await Bun.write(join(garbled, '.spyria-cloud'), '\n')
    expect(await setupIn(garbled)).toBe(
      `${join(garbled, '.spyria-cloud')} names no cloud: remove it, or pass --folder with a new or empty folder`,
    )
    const notAFolder = join(parent, 'not-a-folder')
    await Bun.write(notAFolder, 'mine\n')
    expect(await setupIn(notAFolder)).toBe(`${notAFolder} is not a folder: pass --folder with a folder`)

    const empty = join(parent, 'empty')
    mkdirSync(empty)
    expect(await setupIn(empty)).toBeUndefined()
    await Bun.write(join(empty, 'backend.tf.json'), '{"terraform":{"backend":{"gcs":{"bucket":"acme-state"}}}}\n')
    await Bun.write(join(empty, 'terraform.tfstate'), '{}')
    expect(await setupIn(empty)).toBeUndefined()
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('the host update steps setup prints name what each cloud needs besides the access command', () => {
  expect(hostUpdateStepsOf('aws', 'aws ssm start-session --region eu-west-1 --target i-1')).toBe(
    'When Spyria asks you to update that host, open a shell on it with aws ssm start-session --region eu-west-1 --target i-1 (it needs the Session Manager plugin of the AWS CLI), run sudo -i, then paste the update command it shows.',
  )
  expect(hostUpdateStepsOf('gcp', 'gcloud compute ssh h --tunnel-through-iap')).toBe(
    'When Spyria asks you to update that host, open a shell on it with gcloud compute ssh h --tunnel-through-iap, run sudo -i, then paste the update command it shows.',
  )
  expect(hostUpdateStepsOf('azure', 'az vm run-command invoke --scripts @update.sh')).toBe(
    'When Spyria asks you to update that host, save the update command it shows as update.sh in the current folder, then run there: az vm run-command invoke --scripts @update.sh',
  )
})

test('a one-line list of texts in terraform.tfvars, such as the Azure secret admins, reads back and survives a run of setup', async () => {
  const answers = { secret_admin_object_ids: ['00000000-0000-0000-0000-0000000000aa', ['odd$', '{x}'].join('')] }
  expect(tfVariablesOf(answers)).toBe(
    'secret_admin_object_ids = ["00000000-0000-0000-0000-0000000000aa", "odd$$' + '{x}"]\n',
  )
  expect(tfVariablesFrom(tfVariablesOf(answers))).toEqual(answers)
  expect(tfVariablesFrom('admins = ["a", "b"] # who applies, see [docs]\n')).toEqual({ admins: ['a', 'b'] })
  expect(tfVariablesFrom('admins = [ "a]", "b", ]\nnone = []\n')).toEqual({ admins: ['a]', 'b'], none: [] })

  const azureFolder = mkdtempSync(join(tmpdir(), 'spyria-cloud-'))
  try {
    const setupAzure = () =>
      setupCloud(
        parseFlags([
          ...['setup', '--cloud', 'azure', '--unattended', '--no-start', '--folder', azureFolder, '--version', '1.2.0'],
          ...['--hostname', 'spyria.example.com', '--subscription', 'subscription-1'],
        ]),
        'azure',
        { environment: {} },
      )
    await setupAzure()
    const variablesFile = join(azureFolder, 'terraform.tfvars')
    await Bun.write(variablesFile, `${readFileSync(variablesFile, 'utf8')}secret_admin_object_ids = ["ci-principal"]\n`)
    await setupAzure()
    expect(tfVariablesFrom(readFileSync(variablesFile, 'utf8')).secret_admin_object_ids).toEqual(['ci-principal'])
  } finally {
    rmSync(azureFolder, { recursive: true, force: true })
  }
})

const commandLineOf = ({
  installed = true,
  signedIn = false,
  signsIn = true,
  awsSsoSetting,
}: {
  installed?: boolean
  signedIn?: boolean
  signsIn?: boolean
  awsSsoSetting?: 'sso_session' | 'sso_start_url'
} = {}) => {
  const ranInTerminal: string[] = []
  let isSignedIn = signedIn
  const runner: CommandRunner = {
    isInstalled: () => installed,
    succeeds: (command) => (command.includes('configure') ? command.at(-1) === awsSsoSetting : isSignedIn),
    runInTerminal: (command) => {
      ranInTerminal.push(command.join(' '))
      isSignedIn = signsIn
      return signsIn
    },
    read: () => undefined,
  }
  return { runner, ranInTerminal }
}

test('setup --cloud signs in with the cloud command line when it is not signed in, then goes on', () => {
  const signIns = (['azure', 'gcp', 'aws'] as const).map((cloud) => {
    const commandLine = commandLineOf()
    signInTo(cloud, false, commandLine.runner)
    return commandLine.ranInTerminal
  })
  expect(signIns).toEqual([['az login'], ['gcloud auth application-default login'], ['aws login']])
  const ssoSignIns = (['sso_session', 'sso_start_url'] as const).map((awsSsoSetting) => {
    const commandLine = commandLineOf({ awsSsoSetting })
    signInTo('aws', false, commandLine.runner)
    return commandLine.ranInTerminal
  })
  expect(ssoSignIns).toEqual([['aws sso login'], ['aws sso login']])
})

test('setup --cloud signs in nowhere when already signed in, and stops when the command line is missing or the sign-in fails', () => {
  const signedIn = commandLineOf({ signedIn: true })
  signInTo('azure', false, signedIn.runner)
  expect(signedIn.ranInTerminal).toEqual([])
  expect(() => signInTo('gcp', false, commandLineOf({ installed: false }).runner)).toThrow(
    'The Google Cloud CLI is missing: install it (https://cloud.google.com/sdk/docs/install), then run this again',
  )
  expect(() => signInTo('azure', false, commandLineOf({ signsIn: false }).runner)).toThrow(
    'The sign-in did not complete: run az login, then run this again',
  )
})

test('unattended, setup --cloud never opens a sign-in and says which command to run', () => {
  const unattended = commandLineOf()
  expect(() => signInTo('aws', true, unattended.runner)).toThrow(
    "OpenTofu uses the AWS CLI's sign-in: run aws login, then run this again",
  )
  expect(unattended.ranInTerminal).toEqual([])
})

test('setup needs OpenTofu 1.10 or later, which locks the S3 state without a table', () => {
  expect(isAtLeastTofu110('1.10.6')).toBe(true)
  expect(isAtLeastTofu110('1.11.0')).toBe(true)
  expect(isAtLeastTofu110('2.0.0')).toBe(true)
  expect(isAtLeastTofu110('1.9.1')).toBe(false)
  expect(isAtLeastTofu110('')).toBe(false)
})

test('following a version upgraded from the app takes its root module from the verified OpenTofu bundle of that release', async () => {
  const bundle = new TextEncoder().encode(
    JSON.stringify({
      files: { 'examples/aws/main.tf': 'module "control_plane" {\n  source = "../../modules/aws/control-plane"\n}\n' },
    }),
  )
  const sha256 = new Bun.CryptoHasher('sha256').update(bundle).digest('hex')
  const assets: Record<string, Uint8Array> = {
    'spyria-checksums.txt': new TextEncoder().encode(`${sha256}  spyria-tofu.json\n`),
    'spyria-checksums.txt.sigstore.json': new TextEncoder().encode('bundle'),
    'spyria-tofu.json': bundle,
  }
  const download = async (name: string) => assets[name] ?? new Uint8Array()
  const root = await releasedRootModuleOf('aws', '1.4.0', { download, verify: async () => true, hasCosign: () => true })
  expect(root).toContain('source = "github.com/Camil-H/spyria//deploy/tofu/modules/aws/control-plane?ref=v1.4.0"')
  const refusal = await releasedRootModuleOf('aws', '1.4.0', {
    download,
    verify: async () => false,
    hasCosign: () => true,
  }).catch((error: Error) => error.message)
  expect(refusal).toBe('The checksums of Spyria 1.4.0 are not signed by its Publish workflow')
  const warnings: string[] = []
  await releasedRootModuleOf('aws', '1.4.0', {
    download,
    hasCosign: () => false,
    warn: (message) => void warnings.push(message),
  })
  expect(warnings).toEqual([
    'cosign is missing, so the signature of the root module of Spyria 1.4.0 is not checked, only its checksum',
  ])
})
