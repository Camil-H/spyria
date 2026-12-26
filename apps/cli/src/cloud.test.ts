import './testing/plain-output.ts'
import { afterAll, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type CommandRunner,
  hostUpdateStepsOf,
  initCommandFollowing,
  operatorSettingsInCloud,
  preparedAzureSubscription,
  releasedModulesOf,
  removeGoogleDefaultNetwork,
  rootModuleOf,
  setupCloud,
  setupCommandOf,
  signInTo,
  tfVariablesFrom,
  tfVariablesOf,
} from './cloud.ts'
import { parseFlags } from './flags.ts'

const folder = mkdtempSync(join(tmpdir(), 'spyria-cloud-'))
afterAll(() => rmSync(folder, { recursive: true, force: true }))

const encoded = (text: string) => new TextEncoder().encode(text)
const sha256Of = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
const bundleOf = (files: Record<string, string>) => encoded(JSON.stringify({ files }))
const exampleOf = (cloud: string) =>
  readFileSync(new URL(`../../../deploy/tofu/examples/${cloud}/main.tf`, import.meta.url), 'utf8')
const releasedBundle = bundleOf({
  ...Object.fromEntries(['aws', 'azure', 'gcp'].map((cloud) => [`examples/${cloud}/main.tf`, exampleOf(cloud)])),
  'modules/gcp/control-plane/main.tf': 'locals {}',
  'examples/gcp/.terraform.lock.hcl': 'provider "registry.opentofu.org/hashicorp/google" {}',
})
const releaseWith = (assets: Record<string, Uint8Array>, checksummed = assets) => {
  const checksums = Object.entries(checksummed)
    .map(([name, bytes]) => `${sha256Of(bytes)}  ${name}\n`)
    .join('')
  const published: Record<string, Uint8Array> = {
    ...assets,
    'spyria-checksums.txt': encoded(checksums),
    'spyria-checksums.txt.sigstore.json': encoded('bundle'),
  }
  const downloaded: string[] = []
  const warnings: string[] = []
  return {
    downloaded,
    warnings,
    checks: {
      download: (version: string) => async (name: string) => {
        downloaded.push(`${version} ${name}`)
        const asset = published[name]
        if (!asset) throw new Error(`Downloading ${name} of ${version} failed (404)`)
        return asset
      },
      verify: () => async () => true,
      warn: (message: string) => void warnings.push(message),
    },
  }
}
const release = releaseWith({ 'spyria-tofu.json': releasedBundle }).checks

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
    { environment: {}, release },
  )
  expect(readFileSync(join(folder, 'main.tf'), 'utf8')).toMatch(/source +=\s"\.\/tofu\/modules\/gcp\/control-plane"/)
  expect(readFileSync(join(folder, 'main.tf'), 'utf8')).not.toContain('github.com')
  expect(readFileSync(join(folder, 'tofu/modules/gcp/control-plane/main.tf'), 'utf8')).toBe('locals {}')
  expect(readFileSync(join(folder, 'terraform.tfvars'), 'utf8')).toBe(
    [
      'hostname = "spyria.example.com"',
      'spyria_version = "1.2.0"',
      'size = "small"',
      'project = "acme-prod"',
      'region = "europe-west1"',
      'organizations = "one"',
      'created_hosts = 1',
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
    region: 'eu-west-1',
  }
  expect(tfVariablesFrom(tfVariablesOf(answers))).toEqual(answers)
})

test('spyria setup --cloud run again with only a new version upgrades and keeps every other answer', async () => {
  const setupGcp = (extra: string[], environment = {}) =>
    setupCloud(
      parseFlags(['setup', '--cloud', 'gcp', '--unattended', '--no-start', '--folder', folder, ...extra]),
      'gcp',
      { environment, release },
    )
  await setupGcp([
    ...['--version', '1.2.0', '--hostname', 'spyria.example.com', '--project', 'acme-prod'],
    ...['--size', 'medium', '--region', 'europe-north1'],
  ])
  const before = tfVariablesFrom(readFileSync(join(folder, 'terraform.tfvars'), 'utf8'))
  await setupGcp(['--version', '1.3.0'])
  expect(tfVariablesFrom(readFileSync(join(folder, 'terraform.tfvars'), 'utf8'))).toEqual({
    ...before,
    spyria_version: '1.3.0',
  })
  expect(readFileSync(join(folder, 'main.tf'), 'utf8')).toContain('"./tofu/modules/gcp/control-plane"')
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
  const mailFrom = 'Spyria <no-reply@spyria.example.com>'
  try {
    const setupAzure = (extra: string[] = []) =>
      setupCloud(parseFlags(['setup', '--cloud', 'azure', '--no-start', '--folder', azureFolder, ...extra]), 'azure', {
        environment: { SPYRIA_SETUP_SMTP_URL: 'smtps://resend:secret@smtp.resend.com' },
        release,
      })
    await setupAzure([
      ...['--version', '1.2.0', '--hostname', 'spyria.example.com', '--subscription', 'subscription-1'],
      ...['--mail-from', mailFrom],
    ])
    const saved = () => tfVariablesFrom(readFileSync(join(azureFolder, 'terraform.tfvars'), 'utf8'))
    expect(saved()).toMatchObject({ mail_from: mailFrom, binds_hostname: false })

    await setupAzure()
    expect(questions).toContain(
      `From address of Spyria's emails, for example Spyria <no-reply@example.com> (- removes it) [${mailFrom}]`,
    )
    expect(saved().mail_from).toBe(mailFrom)

    answersByQuestion.push(["From address of Spyria's emails", '-'])
    await setupAzure()
    const removed = saved()
    expect(removed.mail_from).toBeUndefined()
    expect(removed.smtp_url).toBeUndefined()
    expect(removed.hostname).toBe('spyria.example.com')
  } finally {
    globalThis.prompt = originalPrompt
    rmSync(azureFolder, { recursive: true, force: true })
  }
})

test.each(['aws', 'azure', 'gcp'] as const)(
  'on %s, setup asks for no DNS zone or certificate, since the records it prints go to any DNS provider, and binds the hostname only once they exist',
  async (cloud) => {
    const cloudFolder = mkdtempSync(join(tmpdir(), 'spyria-cloud-'))
    const questions: string[] = []
    const originalPrompt = globalThis.prompt
    globalThis.prompt = (question?: string) => {
      questions.push(question ?? '')
      return ''
    }
    try {
      await setupCloud(
        parseFlags([
          ...['setup', '--cloud', cloud, '--no-start', '--folder', cloudFolder, '--version', '1.2.0'],
          ...['--hostname', 'spyria.example.com', '--project', 'acme-prod', '--subscription', 'subscription-1'],
        ]),
        cloud,
        { environment: {}, release },
      )
      expect(questions.filter((question) => /zone|certificate|ARN|bind/i.test(question))).toEqual([])
      const saved = tfVariablesFrom(readFileSync(join(cloudFolder, 'terraform.tfvars'), 'utf8'))
      expect(Object.keys(saved).filter((name) => /zone|certificate/.test(name))).toEqual([])
      expect(saved.binds_hostname).toBe(cloud === 'gcp' ? undefined : false)
    } finally {
      globalThis.prompt = originalPrompt
      rmSync(cloudFolder, { recursive: true, force: true })
    }
  },
)

test('the command that picks setup up again names the folder only when it is not the default one', () => {
  expect(setupCommandOf('aws', join(homedir(), 'spyria-aws'))).toBe('spyria setup --cloud aws')
  expect(setupCommandOf('gcp', '/srv/spyria-prod')).toBe('spyria setup --cloud gcp --folder /srv/spyria-prod')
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
          { environment: {}, release },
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

test('cloud setup takes the from address as a flag and the SMTP URL from the environment, keeps both, and - removes them', async () => {
  const cloudFolder = mkdtempSync(join(tmpdir(), 'spyria-cloud-'))
  try {
    const setupGcp = (extra: string[], environment = {}) =>
      setupCloud(
        parseFlags([
          ...['setup', '--cloud', 'gcp', '--unattended', '--no-start', '--folder', cloudFolder, '--version', '1.2.0'],
          ...['--hostname', 'spyria.example.com', '--project', 'acme-prod', ...extra],
        ]),
        'gcp',
        { environment, release },
      )
    const variables = () => tfVariablesFrom(readFileSync(join(cloudFolder, 'terraform.tfvars'), 'utf8'))
    const mail = {
      mail_from: 'Spyria <no-reply@spyria.example.com>',
      smtp_url: 'smtps://resend:secret@smtp.resend.com',
    }
    await setupGcp(['--mail-from', mail.mail_from], { SPYRIA_SETUP_SMTP_URL: mail.smtp_url })
    expect(variables()).toMatchObject(mail)
    await setupGcp([])
    expect(variables()).toMatchObject(mail)
    await setupGcp(['--mail-from', '-'])
    expect(variables().mail_from).toBeUndefined()
    expect(variables().smtp_url).toBeUndefined()
  } finally {
    rmSync(cloudFolder, { recursive: true, force: true })
  }
})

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
        { environment, release },
      )
    const saved = () => tfVariablesFrom(readFileSync(join(freshFolder, 'terraform.tfvars'), 'utf8'))
    await setupAzure(['--bind-hostname', 'no'])
    expect(saved().binds_hostname).toBe(false)
    await setupAzure(['--bind-hostname', 'yes'])
    expect(saved().binds_hostname).toBe(true)
    await setupAzure([])
    expect(saved().binds_hostname).toBe(true)
    expect(await setupAzure(['--bind-hostname', 'false']).catch((error: Error) => error.message)).toBe(
      '--bind-hostname must be yes or no',
    )
  } finally {
    rmSync(freshFolder, { recursive: true, force: true })
  }
})

test('on Google Cloud, a region in another cloud’s format or a zone is refused before setup writes anything', async () => {
  const freshFolder = mkdtempSync(join(tmpdir(), 'spyria-cloud-'))
  try {
    const setupGcp = (region: string) =>
      setupCloud(
        parseFlags([
          ...['setup', '--cloud', 'gcp', '--unattended', '--no-start', '--folder', freshFolder, '--version', '1.2.0'],
          ...['--hostname', 'spyria.example.com', '--project', 'acme-prod', '--region', region],
        ]),
        'gcp',
        { environment: {}, release },
      )
    for (const region of ['eu-west-1', 'westeurope', 'europe-west1-b', 'EU'])
      expect(await setupGcp(region).catch((error: Error) => error.message)).toBe(
        `${region} is not a Google Cloud region: pass --region with one such as europe-west1 or us-central1 (gcloud compute regions list shows them)`,
      )
    expect(readdirSync(freshFolder)).toEqual([])
    await setupGcp('northamerica-northeast1')
    expect(tfVariablesFrom(readFileSync(join(freshFolder, 'terraform.tfvars'), 'utf8')).region).toBe(
      'northamerica-northeast1',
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
        release,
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
        { environment: {}, release },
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
    const setupIn = (target: string, cloud: 'gcp' | 'aws' = 'gcp', extra: string[] = []) =>
      setupCloud(
        parseFlags([
          ...['setup', '--cloud', cloud, '--unattended', '--no-start', '--folder', target, '--version', '1.2.0'],
          ...['--hostname', 'spyria.example.com', '--project', 'acme-prod', ...extra],
        ]),
        cloud,
        { environment: {}, release },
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
        { environment: {}, release },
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
    expect(await setupIn(empty, 'gcp', ['--created-hosts', '0'])).toBeUndefined()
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
        { environment: {}, release },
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

test('the modules of a release come from its verified OpenTofu bundle, with local sources, whose signature is always checked; a release published before the bundle falls back to GitHub with a warning; a bundle that does not match its checksum, or a release that cannot be downloaded, is refused', async () => {
  const verified = releaseWith({ 'spyria-tofu.json': releasedBundle })
  const modules = await releasedModulesOf('aws', '1.4.0', verified.checks)
  expect(modules.rootModule).toMatch(/source +=\s"\.\/tofu\/modules\/aws\/control-plane"/)
  expect(modules.rootModule).not.toContain('github.com')
  expect(modules.bundle?.['modules/gcp/control-plane/main.tf']).toBe('locals {}')
  expect(verified.downloaded).toContain('1.4.0 spyria-tofu.json')
  expect(verified.downloaded).toContain('1.4.0 spyria-checksums.txt.sigstore.json')
  expect(verified.warnings).toEqual([])

  const unsigned = await releasedModulesOf('aws', '1.4.0', {
    ...verified.checks,
    verify: () => async () => false,
  }).catch((error: Error) => error.message)
  expect(unsigned).toBe('The checksums of Spyria 1.4.0 are not signed by its Publish workflow')

  const beforeTheBundle = releaseWith({ 'spyria-linux-x64': encoded('binary') })
  const fallback = await releasedModulesOf('aws', '0.1.0-rc.10', beforeTheBundle.checks)
  expect(fallback).toEqual({ rootModule: rootModuleOf('aws', '0.1.0-rc.10') })
  expect(beforeTheBundle.downloaded).not.toContain('0.1.0-rc.10 spyria-tofu.json')
  expect(beforeTheBundle.warnings).toEqual([
    'Spyria 0.1.0-rc.10 was published without its OpenTofu bundle, so main.tf takes its modules from GitHub at v0.1.0-rc.10, which nothing verifies',
  ])

  const tampered = releaseWith(
    { 'spyria-tofu.json': bundleOf({ 'examples/aws/main.tf': 'module "x" {}' }) },
    { 'spyria-tofu.json': releasedBundle },
  )
  expect(await releasedModulesOf('aws', '1.4.0', tampered.checks).catch((error: Error) => error.message)).toBe(
    'The spyria-tofu.json of Spyria 1.4.0 does not match its checksum',
  )

  const unreachable = releaseWith({})
  const download = () => async (name: string) => {
    throw new Error(`Downloading ${name} failed (503)`)
  }
  expect(
    await releasedModulesOf('aws', '1.4.0', { ...unreachable.checks, download }).catch((error: Error) => error.message),
  ).toBe('Downloading spyria-checksums.txt failed (503)')
})

test('setup following a deployed release keeps the providers its bundled lockfile pins, and upgrades them only for a release published without one', async () => {
  const pinned = await releasedModulesOf('gcp', '1.4.0', releaseWith({ 'spyria-tofu.json': releasedBundle }).checks)
  expect(pinned.lockfile).toBe('provider "registry.opentofu.org/hashicorp/google" {}')
  expect(initCommandFollowing(pinned)).toEqual(['init', '-input=false'])

  const unpinned = await releasedModulesOf('aws', '1.4.0', releaseWith({ 'spyria-tofu.json': releasedBundle }).checks)
  expect(unpinned.lockfile).toBeUndefined()
  expect(initCommandFollowing(unpinned)).toEqual(['init', '-input=false', '-upgrade'])

  const beforeTheBundle = releaseWith({ 'spyria-linux-x64': encoded('binary') })
  const fallback = await releasedModulesOf('gcp', '0.1.0-rc.10', beforeTheBundle.checks)
  expect(initCommandFollowing(fallback)).toEqual(['init', '-input=false', '-upgrade'])
})

test('setup writes the verified bundle into tofu/ of the folder and its provider lockfile beside main.tf, replacing what an earlier release left there, and a release without the bundle leaves none', async () => {
  const cloudFolder = mkdtempSync(join(tmpdir(), 'spyria-cloud-'))
  try {
    const setupGcp = (version: string, checks: typeof release) =>
      setupCloud(
        parseFlags([
          ...['setup', '--cloud', 'gcp', '--unattended', '--no-start', '--folder', cloudFolder, '--version', version],
          ...['--hostname', 'spyria.example.com', '--project', 'acme-prod'],
        ]),
        'gcp',
        { environment: {}, release: checks },
      )
    await Bun.write(join(cloudFolder, '.spyria-cloud'), 'gcp\n')
    await Bun.write(join(cloudFolder, 'tofu/modules/gcp/control-plane/removed.tf'), 'resource "x" "y" {}')
    await setupGcp('1.4.0', release)
    expect(readdirSync(join(cloudFolder, 'tofu/modules/gcp/control-plane'))).toEqual(['main.tf'])
    expect(readFileSync(join(cloudFolder, '.terraform.lock.hcl'), 'utf8')).toBe(
      'provider "registry.opentofu.org/hashicorp/google" {}',
    )
    expect(statSync(cloudFolder).mode & 0o777).toBe(0o700)

    const beforeTheBundle = releaseWith({ 'spyria-linux-x64': encoded('binary') })
    await setupGcp('0.1.0-rc.10', beforeTheBundle.checks)
    expect(readdirSync(cloudFolder)).not.toContain('tofu')
    expect(readFileSync(join(cloudFolder, 'main.tf'), 'utf8')).toBe(rootModuleOf('gcp', '0.1.0-rc.10'))
  } finally {
    rmSync(cloudFolder, { recursive: true, force: true })
  }
})

const azureRunnerOf = (subscriptionByName: Record<string, string>) => {
  const commands: string[] = []
  const runner: CommandRunner = {
    isInstalled: () => true,
    succeeds: (command) => commands.push(command.join(' ')) > 0,
    runInTerminal: (command) => commands.push(command.join(' ')) > 0,
    read: (command) => {
      const subscription = command[command.indexOf('--subscription') + 1] ?? ''
      return command.includes('--subscription') ? subscriptionByName[subscription] : 'active-subscription-id'
    },
  }
  return { runner, commands }
}

test('on Azure, setup takes a subscription name or id, keeps its id, and registers the resource providers before it creates anything', () => {
  const { runner, commands } = azureRunnerOf({ 'Azure subscription 1': 'subscription-id' })
  expect(preparedAzureSubscription('Azure subscription 1', runner)).toBe('subscription-id')
  const registrations = commands.filter((command) => command.startsWith('az provider register'))
  expect(registrations).toContain('az provider register --subscription subscription-id --namespace Microsoft.Storage')
  expect(registrations).toContain(
    'az provider register --subscription subscription-id --namespace Microsoft.App --wait',
  )
  expect(registrations).toHaveLength(18)
  expect(() => preparedAzureSubscription('Unknown', azureRunnerOf({}).runner)).toThrow(
    "The Azure CLI's sign-in has no subscription Unknown: az account list shows yours, then run this again",
  )
})

test('on Azure, the subscription question offers the signed-in subscription', async () => {
  const azureFolder = mkdtempSync(join(tmpdir(), 'spyria-cloud-'))
  const questions: string[] = []
  const originalPrompt = globalThis.prompt
  globalThis.prompt = (question?: string) => {
    questions.push(question ?? '')
    return ''
  }
  try {
    await setupCloud(
      parseFlags([
        'setup',
        '--cloud',
        'azure',
        '--no-start',
        '--folder',
        azureFolder,
        '--version',
        '1.2.0',
        '--hostname',
        'spyria.example.com',
      ]),
      'azure',
      { environment: {}, release, runner: azureRunnerOf({}).runner },
    )
    expect(questions).toContain('Azure subscription id or name [active-subscription-id]')
  } finally {
    globalThis.prompt = originalPrompt
    rmSync(azureFolder, { recursive: true, force: true })
  }
})

test('on Azure, a subscription given on the command line is not looked up in the Azure CLI before setup writes the files', async () => {
  const azureFolder = mkdtempSync(join(tmpdir(), 'spyria-cloud-'))
  const azureCommands: string[] = []
  const runner: CommandRunner = {
    isInstalled: () => true,
    succeeds: (command) => azureCommands.push(command.join(' ')) > 0,
    runInTerminal: (command) => azureCommands.push(command.join(' ')) > 0,
    read: (command) => String(azureCommands.push(command.join(' '))),
  }
  try {
    await setupCloud(
      parseFlags([
        ...['setup', '--cloud', 'azure', '--unattended', '--no-start', '--folder', azureFolder, '--version', '1.2.0'],
        ...['--hostname', 'spyria.example.com', '--subscription', 'subscription-1'],
      ]),
      'azure',
      { environment: {}, release, runner },
    )
    expect(azureCommands).toEqual([])
    expect(tfVariablesFrom(readFileSync(join(azureFolder, 'terraform.tfvars'), 'utf8')).subscription_id).toBe(
      'subscription-1',
    )
  } finally {
    rmSync(azureFolder, { recursive: true, force: true })
  }
})

const googleRunnerOf = (answers: Record<string, string>) => {
  const deletions: string[] = []
  const runner: CommandRunner = {
    isInstalled: () => true,
    succeeds: (command) => deletions.push(command.join(' ')) > 0,
    runInTerminal: () => true,
    read: (command) => answers[command[2] ?? ''],
  }
  return { runner, deletions }
}

test('on Google Cloud, setup removes the default network Google creates and its open firewall rules, unless a VM uses it', () => {
  const unused = googleRunnerOf({ networks: 'default', 'firewall-rules': 'default-allow-ssh\ndefault-allow-rdp' })
  removeGoogleDefaultNetwork('acme', unused.runner)
  expect(unused.deletions).toEqual([
    'gcloud compute firewall-rules delete default-allow-ssh default-allow-rdp --quiet --project acme',
    'gcloud compute networks delete default --quiet --project acme',
  ])
  const used = googleRunnerOf({ networks: 'default', instances: 'my-vm' })
  removeGoogleDefaultNetwork('acme', used.runner)
  expect(used.deletions).toEqual([])
  const absent = googleRunnerOf({})
  removeGoogleDefaultNetwork('acme', absent.runner)
  expect(absent.deletions).toEqual([])
})

test('cloud setup asks the organizations a first setup serves, one unless answered, keeps several for a configuration written before the question, and workspace-link refuses one while the operator still lists its workspaces', async () => {
  const cloudFolder = mkdtempSync(join(tmpdir(), 'spyria-cloud-'))
  try {
    const setupGcp = (extra: string[]) =>
      setupCloud(
        parseFlags([
          ...['setup', '--cloud', 'gcp', '--unattended', '--no-start', '--folder', cloudFolder, '--version', '1.2.0'],
          ...['--hostname', 'spyria.example.com', '--project', 'acme-prod', ...extra],
        ]),
        'gcp',
        { environment: {}, release },
      )
    const variablesFile = join(cloudFolder, 'terraform.tfvars')
    const organizations = () => tfVariablesFrom(readFileSync(variablesFile, 'utf8')).organizations
    const refusalOf = (command: string, options: { forNewWorkspace?: boolean }) =>
      operatorSettingsInCloud(
        parseFlags([command, '--folder', cloudFolder]),
        'gcp',
        async () => {
          throw new Error('tofu is not reached')
        },
        options,
      ).catch((error: Error) => error.message)
    const workspaceLinkRefusal = () => refusalOf('workspace-link', { forNewWorkspace: true })
    await setupGcp([])
    expect(organizations()).toBe('one')
    expect(await workspaceLinkRefusal()).toStartWith(
      'This Spyria serves one organization, which holds a single workspace: to serve several, run spyria setup --cloud gcp',
    )
    expect(await refusalOf('workspaces', {})).toBe('tofu is not reached')
    const { organizations: _, ...earlier } = tfVariablesFrom(readFileSync(variablesFile, 'utf8'))
    writeFileSync(variablesFile, tfVariablesOf(earlier))
    await setupGcp([])
    expect(organizations()).toBe('several')
    expect(await workspaceLinkRefusal()).toBe('tofu is not reached')
    await setupGcp(['--organizations', 'one'])
    expect(organizations()).toBe('one')
  } finally {
    rmSync(cloudFolder, { recursive: true, force: true })
  }
})

test('cloud setup lets each workspace create one runtime host unless --created-hosts says otherwise, keeps the number, and turns created hosts off in a folder naming its own backend, refusing more there', async () => {
  const cloudFolder = mkdtempSync(join(tmpdir(), 'spyria-cloud-'))
  try {
    const setupAws = (extra: string[]) =>
      setupCloud(
        parseFlags([
          ...['setup', '--cloud', 'aws', '--unattended', '--no-start', '--folder', cloudFolder, '--version', '1.2.0'],
          ...['--hostname', 'spyria.example.com', ...extra],
        ]),
        'aws',
        { environment: {}, release },
      ).catch((error: Error) => error.message)
    const variablesFile = join(cloudFolder, 'terraform.tfvars')
    const createdHosts = () => tfVariablesFrom(readFileSync(variablesFile, 'utf8')).created_hosts
    const ownBackendRefusal =
      "Workspaces can create runtime hosts only when Spyria's OpenTofu state is kept in the cloud, and this folder names its own backend: pass --created-hosts 0"
    expect(await setupAws([])).toBeUndefined()
    expect(createdHosts()).toBe(1)
    expect(await setupAws(['--created-hosts', '3'])).toBeUndefined()
    expect(await setupAws([])).toBeUndefined()
    expect(createdHosts()).toBe(3)
    expect(await setupAws(['--created-hosts', 'two'])).toBe('--created-hosts takes a whole number, 0 or more')
    expect(await setupAws(['--created-hosts', '-1'])).toBe('--created-hosts takes a whole number, 0 or more')
    expect(createdHosts()).toBe(3)

    writeFileSync(join(cloudFolder, 'backend.tf'), 'terraform {\n  backend "s3" {}\n}\n')
    expect(await setupAws([])).toBe(ownBackendRefusal)
    expect(createdHosts()).toBe(3)
    expect(await setupAws(['--created-hosts', '0'])).toBeUndefined()
    expect(createdHosts()).toBe(0)
    expect(await setupAws(['--created-hosts', '1'])).toBe(ownBackendRefusal)
    expect(await setupAws([])).toBeUndefined()
    expect(createdHosts()).toBe(0)
    const { created_hosts: _, ...earlier } = tfVariablesFrom(readFileSync(variablesFile, 'utf8'))
    writeFileSync(variablesFile, tfVariablesOf(earlier))
    expect(await setupAws([])).toBeUndefined()
    expect(createdHosts()).toBe(0)
  } finally {
    rmSync(cloudFolder, { recursive: true, force: true })
  }
})

test('cloud setup writes billing through Stripe with its lookup keys and keys, keeps them, refuses it for one organization, and --billing off removes them', async () => {
  const cloudFolder = mkdtempSync(join(tmpdir(), 'spyria-cloud-'))
  try {
    const setupGcp = (extra: string[], environment = {}) =>
      setupCloud(
        parseFlags([
          ...['setup', '--cloud', 'gcp', '--unattended', '--no-start', '--folder', cloudFolder, '--version', '1.2.0'],
          ...['--hostname', 'spyria.example.com', '--project', 'acme-prod', ...extra],
        ]),
        'gcp',
        { environment, release },
      ).catch((error: Error) => error.message)
    const variables = () => tfVariablesFrom(readFileSync(join(cloudFolder, 'terraform.tfvars'), 'utf8'))
    const stripe = {
      billing: 'stripe',
      stripe_secret_key: 'rk_live_stripe',
      stripe_webhook_secret: 'whsec_stripe',
      stripe_team_monthly_lookup_key: 'spyria-team-monthly',
      stripe_team_yearly_lookup_key: 'spyria-team-yearly',
      stripe_runtime_small_lookup_key: 'spyria-runtime-small',
      stripe_runtime_medium_lookup_key: 'spyria-runtime-medium',
      stripe_runtime_large_lookup_key: 'spyria-runtime-large',
      runtime_hours_small: '40',
      runtime_hours_medium: '0',
      runtime_hours_large: '7.5',
      runtime_trial_days: '14',
    }
    const stripeSetup = [
      ...['--billing', 'stripe'],
      ...['--stripe-team-monthly-lookup-key', stripe.stripe_team_monthly_lookup_key],
      ...['--stripe-team-yearly-lookup-key', stripe.stripe_team_yearly_lookup_key],
      ...['--stripe-runtime-small-lookup-key', stripe.stripe_runtime_small_lookup_key],
      ...['--stripe-runtime-medium-lookup-key', stripe.stripe_runtime_medium_lookup_key],
      ...['--stripe-runtime-large-lookup-key', stripe.stripe_runtime_large_lookup_key],
      ...['--runtime-hours-small', stripe.runtime_hours_small],
      ...['--runtime-hours-medium', stripe.runtime_hours_medium],
      ...['--runtime-hours-large', stripe.runtime_hours_large],
      ...['--runtime-trial-days', stripe.runtime_trial_days],
    ]
    const stripeSecrets = {
      SPYRIA_SETUP_STRIPE_SECRET_KEY: stripe.stripe_secret_key,
      SPYRIA_SETUP_STRIPE_WEBHOOK_SECRET: stripe.stripe_webhook_secret,
    }
    expect(await setupGcp(stripeSetup, stripeSecrets)).toBe(
      'Billing through Stripe sells a plan to each organization, so it needs a Spyria serving several: pass --organizations several, or --billing off',
    )
    expect(await setupGcp(['--organizations', 'several'])).toBeUndefined()
    expect(variables().billing).toBeUndefined()
    expect(await setupGcp(stripeSetup)).toBe('SPYRIA_SETUP_STRIPE_SECRET_KEY is required with billing through Stripe')
    expect(await setupGcp([...stripeSetup, '--runtime-hours-large', '7,5'], stripeSecrets)).toBe(
      '--runtime-hours-large must be a number of hours from 0, such as 40 or 7.5',
    )
    expect(await setupGcp([...stripeSetup, '--runtime-trial-days', '-1'], stripeSecrets)).toBe(
      '--runtime-trial-days must be a whole number of days from 0, such as 7',
    )
    expect(await setupGcp(stripeSetup, stripeSecrets)).toBeUndefined()
    expect(variables()).toMatchObject(stripe)
    expect(await setupGcp([])).toBeUndefined()
    expect(variables()).toMatchObject(stripe)
    expect(await setupGcp(['--billing', 'off'])).toBeUndefined()
    for (const name of Object.keys(stripe)) expect(variables()[name]).toBeUndefined()
    expect(variables().organizations).toBe('several')
  } finally {
    rmSync(cloudFolder, { recursive: true, force: true })
  }
})

test('cloud setup takes the terms and privacy links of free workspaces from SPYRIA_TERMS_URL and SPYRIA_PRIVACY_URL, trimmed, keeps them, refuses what the server would refuse at start, and empty ones remove them', async () => {
  const cloudFolder = mkdtempSync(join(tmpdir(), 'spyria-cloud-'))
  try {
    const setupGcp = (environment = {}) =>
      setupCloud(
        parseFlags([
          ...['setup', '--cloud', 'gcp', '--unattended', '--no-start', '--folder', cloudFolder, '--version', '1.2.0'],
          ...['--hostname', 'spyria.example.com', '--project', 'acme-prod'],
        ]),
        'gcp',
        { environment, release },
      ).catch((error: Error) => error.message)
    const legalLinks = () => {
      const { terms_url, privacy_url } = tfVariablesFrom(readFileSync(join(cloudFolder, 'terraform.tfvars'), 'utf8'))
      return { terms_url, privacy_url }
    }
    const both = { SPYRIA_TERMS_URL: ' https://example.com/terms ', SPYRIA_PRIVACY_URL: 'https://example.com/privacy' }
    expect(await setupGcp()).toBeUndefined()
    expect(legalLinks()).toEqual({ terms_url: undefined, privacy_url: undefined })
    for (const refused of ['http://example.com/terms', 'mailto:legal@example.com', 'https://', 'https://exa mple.com'])
      expect(await setupGcp({ ...both, SPYRIA_TERMS_URL: refused })).toBe(
        'SPYRIA_TERMS_URL must be an https URL, such as https://example.com/terms',
      )
    expect(await setupGcp({ ...both, SPYRIA_PRIVACY_URL: 'http://example.com/privacy' })).toBe(
      'SPYRIA_PRIVACY_URL must be an https URL, such as https://example.com/privacy',
    )
    expect(await setupGcp({ SPYRIA_TERMS_URL: 'https://example.com/terms' })).toBe(
      'Set both SPYRIA_TERMS_URL and SPYRIA_PRIVACY_URL, or neither: free workspaces ask to accept both',
    )
    expect(legalLinks()).toEqual({ terms_url: undefined, privacy_url: undefined })
    expect(await setupGcp(both)).toBeUndefined()
    expect(legalLinks()).toEqual({ terms_url: 'https://example.com/terms', privacy_url: 'https://example.com/privacy' })
    expect(await setupGcp()).toBeUndefined()
    expect(legalLinks()).toEqual({ terms_url: 'https://example.com/terms', privacy_url: 'https://example.com/privacy' })
    expect(await setupGcp({ SPYRIA_TERMS_URL: '', SPYRIA_PRIVACY_URL: '' })).toBeUndefined()
    expect(legalLinks()).toEqual({ terms_url: undefined, privacy_url: undefined })
  } finally {
    rmSync(cloudFolder, { recursive: true, force: true })
  }
})

test('cloud setup takes where members ask about the Enterprise plan from SPYRIA_ENTERPRISE_URL, trimmed, keeps it, refuses what the server would refuse at start, and an empty one removes it', async () => {
  const cloudFolder = mkdtempSync(join(tmpdir(), 'spyria-cloud-'))
  try {
    const setupGcp = (environment = {}) =>
      setupCloud(
        parseFlags([
          ...['setup', '--cloud', 'gcp', '--unattended', '--no-start', '--folder', cloudFolder, '--version', '1.2.0'],
          ...['--hostname', 'spyria.example.com', '--project', 'acme-prod'],
        ]),
        'gcp',
        { environment, release },
      ).catch((error: Error) => error.message)
    const enterpriseUrl = () =>
      tfVariablesFrom(readFileSync(join(cloudFolder, 'terraform.tfvars'), 'utf8')).enterprise_url
    expect(await setupGcp()).toBeUndefined()
    expect(enterpriseUrl()).toBeUndefined()
    for (const refused of [
      'http://example.com/enterprise',
      'mailto:sales',
      'mailto:sales@',
      'https://',
      'https://exa mple.com',
    ])
      expect(await setupGcp({ SPYRIA_ENTERPRISE_URL: refused })).toBe(
        'SPYRIA_ENTERPRISE_URL must be an https URL or a mailto: address, such as mailto:sales@example.com',
      )
    expect(enterpriseUrl()).toBeUndefined()
    expect(await setupGcp({ SPYRIA_ENTERPRISE_URL: ' mailto:sales@example.com ' })).toBeUndefined()
    expect(enterpriseUrl()).toBe('mailto:sales@example.com')
    expect(await setupGcp({ SPYRIA_ENTERPRISE_URL: 'mailto:sales@example.com' })).toBeUndefined()
    expect(enterpriseUrl()).toBe('mailto:sales@example.com')
    expect(await setupGcp()).toBeUndefined()
    expect(enterpriseUrl()).toBe('mailto:sales@example.com')
    expect(await setupGcp({ SPYRIA_ENTERPRISE_URL: 'https://example.com/enterprise' })).toBeUndefined()
    expect(enterpriseUrl()).toBe('https://example.com/enterprise')
    expect(await setupGcp({ SPYRIA_ENTERPRISE_URL: '' })).toBeUndefined()
    expect(enterpriseUrl()).toBeUndefined()
  } finally {
    rmSync(cloudFolder, { recursive: true, force: true })
  }
})
