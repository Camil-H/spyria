import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import awsExample from '../../../deploy/tofu/examples/aws/main.tf' with { type: 'text' }
import azureExample from '../../../deploy/tofu/examples/azure/main.tf' with { type: 'text' }
import gcpExample from '../../../deploy/tofu/examples/gcp/main.tf' with { type: 'text' }
import { type DnsRecord, finishHttps, recordLinesOf } from './cloud-https.ts'
import { backendFileOf, hasOwnBackend, signedInPrincipalOf, stateBackendOf, stateFileName } from './cloud-state.ts'
import { installFolderOf } from './commands.ts'
import { askerOf, type Flags, type ProcessEnvironment } from './flags.ts'
import { repository } from './github.ts'
import type { OperatorSettings } from './operator-api.ts'
import { cliVersion, isNewerVersion, latestVersion } from './release.ts'
import {
  type AssetDownload,
  cosignCheckOf,
  downloadFrom,
  releaseAssetsOf,
  type SignatureCheck,
} from './release-assets.ts'
import {
  mailFromQuestion,
  mailGuide,
  type Organizations,
  organizationsOf,
  removal,
  smtpUrlOf,
  stripeBillingOf,
} from './setup-steps.ts'
import { clearStaleStateLock } from './state-lock.ts'
import { say } from './terminal.ts'
import {
  bundledLockfileOf,
  bundledRootModuleOf,
  removeTofuBundle,
  type TofuBundleFiles,
  tofuBundleFilesOf,
  tofuBundleName,
  withModuleSources,
  writeLockfile,
  writeTofuBundle,
} from './tofu-bundle.ts'
import { pinnedTools, toolPathOf, toolsFolder } from './tools.ts'
import { assertServesSeveralOrganizations } from './workspace-link.ts'

export const clouds = ['aws', 'azure', 'gcp'] as const
export type Cloud = (typeof clouds)[number]
type TfValue = string | boolean | number | string[]
type TfVariables = Record<string, TfValue>

const examples: Record<Cloud, string> = { aws: awsExample, azure: azureExample, gcp: gcpExample }
export const cloudNames: Record<Cloud, string> = { aws: 'AWS', azure: 'Azure', gcp: 'Google Cloud' }
const quietCloudCommandLines = { PYTHONWARNINGS: 'ignore', AZURE_CORE_ONLY_SHOW_ERRORS: 'true' }
const commandLines: Record<Cloud, { name: string; install: string; check: string[] }> = {
  aws: {
    name: 'AWS CLI',
    install: 'https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html',
    check: ['aws', 'sts', 'get-caller-identity'],
  },
  azure: {
    name: 'Azure CLI',
    install: 'https://learn.microsoft.com/cli/azure/install-azure-cli',
    check: ['az', 'account', 'show'],
  },
  gcp: {
    name: 'Google Cloud CLI',
    install: 'https://cloud.google.com/sdk/docs/install',
    check: ['gcloud', 'auth', 'application-default', 'print-access-token'],
  },
}

export type CommandRunner = {
  isInstalled: (tool: string) => boolean
  succeeds: (command: string[]) => boolean
  runInTerminal: (command: string[]) => boolean
  read: (command: string[]) => string | undefined
}

export const commandRunner: CommandRunner = {
  isInstalled: (tool) => Bun.which(tool) !== null,
  succeeds: (command) => Bun.spawnSync(command, { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0,
  runInTerminal: (command) =>
    Bun.spawnSync(command, { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' }).exitCode === 0,
  read: (command) => {
    const result = Bun.spawnSync(command, { stdout: 'pipe', stderr: 'inherit' })
    return result.exitCode === 0 ? result.stdout.toString().trim() || undefined : undefined
  },
}

const signInCommandOf = (cloud: Cloud, runner: CommandRunner) => {
  if (cloud === 'azure') return ['az', 'login']
  if (cloud === 'gcp') return ['gcloud', 'auth', 'application-default', 'login']
  const usesSso =
    runner.succeeds(['aws', 'configure', 'get', 'sso_session']) ||
    runner.succeeds(['aws', 'configure', 'get', 'sso_start_url'])
  return usesSso ? ['aws', 'sso', 'login'] : ['aws', 'login']
}

export const signInTo = (cloud: Cloud, isUnattended: boolean, runner: CommandRunner = commandRunner) => {
  const commandLine = commandLines[cloud]
  const tool = commandLine.check[0] ?? ''
  if (!runner.isInstalled(tool))
    throw new Error(`The ${commandLine.name} is missing: install it (${commandLine.install}), then run this again`)
  if (runner.succeeds(commandLine.check)) return
  const signIn = signInCommandOf(cloud, runner)
  if (isUnattended)
    throw new Error(`OpenTofu uses the ${commandLine.name}'s sign-in: run ${signIn.join(' ')}, then run this again`)
  say.step(`Signing in with ${signIn.join(' ')}, which OpenTofu then uses`)
  if (!runner.runInTerminal(signIn) || !runner.succeeds(commandLine.check))
    throw new Error(`The sign-in did not complete: run ${signIn.join(' ')}, then run this again`)
}

const azureResourceProviders = [
  'Microsoft.App',
  'Microsoft.Compute',
  'Microsoft.DBforPostgreSQL',
  'Microsoft.KeyVault',
  'Microsoft.Logic',
  'Microsoft.ManagedIdentity',
  'Microsoft.Network',
  'Microsoft.OperationalInsights',
  'Microsoft.Storage',
]

const activeAzureSubscriptionOf = (runner: CommandRunner) =>
  (runner.isInstalled('az') && runner.read(['az', 'account', 'show', '--query', 'id', '-o', 'tsv'])) || ''

export const preparedAzureSubscription = (subscription: string, runner: CommandRunner = commandRunner) => {
  const id = runner.read(['az', 'account', 'show', '--subscription', subscription, '--query', 'id', '-o', 'tsv'])
  if (!id)
    throw new Error(
      `The Azure CLI's sign-in has no subscription ${subscription}: az account list shows yours, then run this again`,
    )
  say.step('Registering the Azure resource providers Spyria uses (a few minutes the first time)')
  const register = (namespace: string) => ['az', 'provider', 'register', '--subscription', id, '--namespace', namespace]
  for (const namespace of azureResourceProviders) runner.succeeds(register(namespace))
  for (const namespace of azureResourceProviders)
    if (!runner.runInTerminal([...register(namespace), '--wait']))
      throw new Error(`Registering the Azure resource provider ${namespace} failed: the command above says why`)
  return id
}

export const removeGoogleDefaultNetwork = (project: string, runner: CommandRunner = commandRunner) => {
  const gcloud = (...command: string[]) => ['gcloud', 'compute', ...command, '--project', project]
  const onDefaultNetwork = '--filter=network~/networks/default$'
  if (!runner.read(gcloud('networks', 'list', '--filter=name=default', '--format=value(name)'))) return
  if (
    runner.read(
      gcloud('instances', 'list', '--filter=networkInterfaces.network~/networks/default$', '--format=value(name)'),
    )
  )
    return say.note('Kept the default network of the project, which Google created: a VM uses it.')
  const firewallRules = runner.read(gcloud('firewall-rules', 'list', onDefaultNetwork, '--format=value(name)'))
  const removed =
    (!firewallRules || runner.succeeds(gcloud('firewall-rules', 'delete', ...firewallRules.split('\n'), '--quiet'))) &&
    runner.succeeds(gcloud('networks', 'delete', 'default', '--quiet'))
  if (removed)
    say.note(
      'Removed the default network Google created with the Compute API, and its firewall rules open to the internet: Spyria uses its own.',
    )
  else
    say.warn(
      'The default network Google created could not be removed: delete it in the console, Spyria does not use it.',
    )
}

export const rootModuleOf = (cloud: Cloud, version: string) =>
  withModuleSources(
    examples[cloud],
    (module) => `github.com/${repository}//deploy/tofu/modules/${module}?ref=v${version}`,
  )

const hclStringOf = (value: string) =>
  JSON.stringify(value)
    .replaceAll('${', () => '$${')
    .replaceAll('%{', () => '%%{')

const hclValueOf = (value: TfValue) => {
  if (Array.isArray(value)) return `[${value.map(hclStringOf).join(', ')}]`
  return typeof value === 'string' ? hclStringOf(value) : String(value)
}

export const tfVariablesOf = (variables: TfVariables) =>
  Object.entries(variables)
    .filter(([, value]) => value !== '')
    .map(([name, value]) => `${name} = ${hclValueOf(value)}\n`)
    .join('')

const isBlankOrComment = (text: string) => /^\s*((#|\/\/).*)?$/.test(text)

const unescapedHclString = (text: string) => text.replaceAll('$${', () => '${').replaceAll('%%{', () => '%{')

const hclStringAt = (value: string) => {
  let end = 1
  while (end < value.length && value[end] !== '"') end += value[end] === '\\' ? 2 : 1
  if (!value.startsWith('"') || end >= value.length) return undefined
  try {
    return { text: unescapedHclString(JSON.parse(value.slice(0, end + 1)) as string), rest: value.slice(end + 1) }
  } catch {
    return undefined
  }
}

const hclStringFrom = (value: string) => {
  const string = hclStringAt(value)
  return string && isBlankOrComment(string.rest) ? string.text : undefined
}

const hclListFrom = (value: string) => {
  const items: string[] = []
  let rest = value.slice(1).trimStart()
  while (!rest.startsWith(']')) {
    const item = hclStringAt(rest)
    if (!item) return undefined
    items.push(item.text)
    rest = item.rest.trimStart()
    if (rest.startsWith(',')) rest = rest.slice(1).trimStart()
    else if (!rest.startsWith(']')) return undefined
  }
  return isBlankOrComment(rest.slice(1)) ? items : undefined
}

const tfValueFrom = (value: string): TfValue | undefined => {
  const [, literal = '', rest = ''] = /^(true|false|-?\d+(?:\.\d+)?)(.*)$/.exec(value) ?? []
  if (literal && isBlankOrComment(rest))
    return literal === 'true' || literal === 'false' ? literal === 'true' : Number(literal)
  if (value.startsWith('[')) return hclListFrom(value)
  return value.startsWith('"') ? hclStringFrom(value) : undefined
}

export const tfVariablesFrom = (text: string): TfVariables =>
  Object.fromEntries(
    text.split(/\r?\n/).flatMap((line, index): [string, TfValue][] => {
      if (isBlankOrComment(line)) return []
      const [, name = '', value = ''] = /^\s*([A-Za-z_][\w-]*)\s*=\s*(.*)$/.exec(line) ?? []
      const parsed = name ? tfValueFrom(value) : undefined
      if (parsed === undefined)
        throw new Error(
          `Line ${index + 1} of terraform.tfvars is not a text, number, true or false, or list of texts on one line: fix it, then run this again`,
        )
      return [[name, parsed]]
    }),
  )

const stringOf = (value: TfValue | undefined) => (typeof value === 'string' ? value : '')
const numberTextOf = (value: TfValue | undefined) => (typeof value === 'number' ? String(value) : stringOf(value))

const optionalAnswerOf =
  (asker: ReturnType<typeof askerOf>, existing: TfVariables) =>
  (flag: string, variable: string, question: string, whenEmpty: string) => {
    const saved = stringOf(existing[variable])
    const answer = saved
      ? asker.ask(flag, `${question} (${removal} removes it)`, saved)
      : asker.ask(flag, `${question} (${whenEmpty})`)
    return answer === removal ? '' : answer
  }
const mailVariablesOf = (asker: ReturnType<typeof askerOf>, existing: TfVariables, isUnattended: boolean) => {
  if (!isUnattended && existing.mail_from === undefined) {
    say.blank()
    say.note(mailGuide)
  }
  const mailFrom = optionalAnswerOf(asker, existing)('mail-from', 'mail_from', mailFromQuestion, 'empty to skip')
  return { mail_from: mailFrom, smtp_url: mailFrom ? smtpUrlOf(asker, stringOf(existing.smtp_url)) : '' }
}

const billingVariablesOf = (
  asker: ReturnType<typeof askerOf>,
  existing: TfVariables,
  { hostname, organizations, isUnattended }: { hostname: string; organizations: Organizations; isUnattended: boolean },
) => {
  const stripeBilling = stripeBillingOf(
    { ...asker, isUnattended },
    {
      origin: `https://${hostname}`,
      organizations,
      savedBilling: existing.billing === undefined ? undefined : stringOf(existing.billing),
      saved: {
        secretKey: stringOf(existing.stripe_secret_key),
        webhookSecret: stringOf(existing.stripe_webhook_secret),
        teamMonthlyLookupKey: stringOf(existing.stripe_team_monthly_lookup_key),
        teamYearlyLookupKey: stringOf(existing.stripe_team_yearly_lookup_key),
        runtimeSmallLookupKey: stringOf(existing.stripe_runtime_small_lookup_key),
        runtimeMediumLookupKey: stringOf(existing.stripe_runtime_medium_lookup_key),
        runtimeLargeLookupKey: stringOf(existing.stripe_runtime_large_lookup_key),
        runtimeHoursSmall: numberTextOf(existing.runtime_hours_small),
        runtimeHoursMedium: numberTextOf(existing.runtime_hours_medium),
        runtimeHoursLarge: numberTextOf(existing.runtime_hours_large),
        runtimeTrialDays: numberTextOf(existing.runtime_trial_days),
      },
    },
  )
  return {
    billing: stripeBilling ? 'stripe' : '',
    stripe_secret_key: stripeBilling?.secretKey ?? '',
    stripe_webhook_secret: stripeBilling?.webhookSecret ?? '',
    stripe_team_monthly_lookup_key: stripeBilling?.teamMonthlyLookupKey ?? '',
    stripe_team_yearly_lookup_key: stripeBilling?.teamYearlyLookupKey ?? '',
    stripe_runtime_small_lookup_key: stripeBilling?.runtimeSmallLookupKey ?? '',
    stripe_runtime_medium_lookup_key: stripeBilling?.runtimeMediumLookupKey ?? '',
    stripe_runtime_large_lookup_key: stripeBilling?.runtimeLargeLookupKey ?? '',
    runtime_hours_small: stripeBilling?.runtimeHoursSmall ?? '',
    runtime_hours_medium: stripeBilling?.runtimeHoursMedium ?? '',
    runtime_hours_large: stripeBilling?.runtimeHoursLarge ?? '',
    runtime_trial_days: stripeBilling?.runtimeTrialDays ?? '',
  }
}

const enterpriseUrlPattern = /^(https:\/\/[^/?#\s]+([/?#]\S*)?|mailto:[^@\s]+@[^@\s?]+(\?\S*)?)$/

const enterpriseUrlOf = (environment: ProcessEnvironment, saved: string) => {
  const enterpriseUrl = (environment.SPYRIA_ENTERPRISE_URL ?? saved).trim()
  if (enterpriseUrl !== '' && !(enterpriseUrlPattern.test(enterpriseUrl) && URL.parse(enterpriseUrl) !== null))
    throw new Error('SPYRIA_ENTERPRISE_URL must be an https URL or a mailto: address, such as mailto:sales@example.com')
  return enterpriseUrl
}

const httpsUrlPattern = /^https:\/\/[^/?#\s]+([/?#]\S*)?$/

const httpsUrlSettingOf = (environment: ProcessEnvironment, name: string, saved: string, example: string) => {
  const value = (environment[name] ?? saved).trim()
  if (value !== '' && !(httpsUrlPattern.test(value) && URL.parse(value) !== null))
    throw new Error(`${name} must be an https URL, such as ${example}`)
  return value
}

const legalLinksOf = (environment: ProcessEnvironment, was: (name: string) => string) => {
  const terms_url = httpsUrlSettingOf(environment, 'SPYRIA_TERMS_URL', was('terms_url'), 'https://example.com/terms')
  const privacy_url = httpsUrlSettingOf(
    environment,
    'SPYRIA_PRIVACY_URL',
    was('privacy_url'),
    'https://example.com/privacy',
  )
  if ((terms_url === '') !== (privacy_url === ''))
    throw new Error('Set both SPYRIA_TERMS_URL and SPYRIA_PRIVACY_URL, or neither: free workspaces ask to accept both')
  return { terms_url, privacy_url }
}

const sizes = ['small', 'medium', 'large'] as const
const choiceOf = <Choice extends string>(choices: readonly [Choice, ...Choice[]], previous: string) =>
  choices.find((choice) => choice === previous) ?? choices[0]

const googleRegionOf = (region: string) => {
  if (!/^[a-z]+-[a-z]+\d+$/.test(region))
    throw new Error(
      `${region} is not a Google Cloud region: pass --region with one such as europe-west1 or us-central1 (gcloud compute regions list shows them)`,
    )
  return region
}

const wholeNumberOf = (text: string) => (/^\d+$/.test(text) ? Number(text) : undefined)

const createdHostsOf = (asker: ReturnType<typeof askerOf>, existing: TfVariables, namesOwnBackend: boolean) => {
  const given = asker.given('created-hosts')
    ? asker.ask('created-hosts', 'Runtime hosts each workspace may create')
    : ''
  if (given !== '' && wholeNumberOf(given) === undefined)
    throw new Error('--created-hosts takes a whole number, 0 or more')
  const saved = existing.created_hosts === undefined ? undefined : wholeNumberOf(String(existing.created_hosts))
  if (existing.created_hosts !== undefined && saved === undefined)
    throw new Error('created_hosts in terraform.tfvars is not a whole number, 0 or more: fix it, then run this again')
  const createdHosts = wholeNumberOf(given) ?? saved ?? (namesOwnBackend ? 0 : 1)
  if (namesOwnBackend && createdHosts > 0)
    throw new Error(
      "Workspaces can create runtime hosts only when Spyria's OpenTofu state is kept in the cloud, and this folder names its own backend: pass --created-hosts 0",
    )
  return createdHosts
}

const bindsHostnameOf = (asker: ReturnType<typeof askerOf>, existing: TfVariables) =>
  asker.given('bind-hostname')
    ? asker.choose('bind-hostname', 'Bind the hostname', ['yes', 'no'], 'yes') === 'yes'
    : existing.binds_hostname === true

const cloudVariablesOf = (
  cloud: Cloud,
  asker: ReturnType<typeof askerOf>,
  existing: TfVariables,
  runner: CommandRunner,
): TfVariables => {
  const was = (name: string) => stringOf(existing[name])
  if (cloud === 'aws')
    return {
      region: asker.ask('region', 'AWS region', was('region') || 'eu-west-1'),
      binds_hostname: bindsHostnameOf(asker, existing),
    }
  if (cloud === 'azure')
    return {
      subscription_id: asker.require(
        'subscription',
        'Azure subscription id or name',
        was('subscription_id') || (asker.given('subscription') ? '' : activeAzureSubscriptionOf(runner)),
      ),
      location: asker.ask('region', 'Azure region', was('location') || 'westeurope'),
      binds_hostname: bindsHostnameOf(asker, existing),
    }
  return {
    project: asker.require('project', 'Google Cloud project id', was('project')),
    region: googleRegionOf(asker.ask('region', 'Google Cloud region', was('region') || 'europe-west1')),
  }
}

const markerFile = '.spyria-cloud'

export const markedCloudOf = (folder: string): Cloud | 'unknown' | undefined => {
  const marker = join(folder, markerFile)
  if (!existsSync(marker)) return undefined
  const named = statSync(marker).isFile() ? readFileSync(marker, 'utf8').trim() : ''
  return clouds.find((candidate) => candidate === named) ?? 'unknown'
}

const assertFolderFor = (folder: string, cloud: Cloud) => {
  if (!existsSync(folder)) return
  if (!statSync(folder).isDirectory()) throw new Error(`${folder} is not a folder: pass --folder with a folder`)
  const markedCloud = markedCloudOf(folder)
  if (markedCloud === 'unknown')
    throw new Error(
      `${join(folder, markerFile)} names no cloud: remove it, or pass --folder with a new or empty folder`,
    )
  if (markedCloud === undefined && readdirSync(folder).length > 0)
    throw new Error(`${folder} was not made by spyria setup --cloud: pass --folder with a new or empty folder`)
  if (markedCloud !== undefined && markedCloud !== cloud)
    throw new Error(`${folder} holds Spyria on ${markedCloud}: pass --folder with a folder for ${cloud}`)
}

export const setupCommandOf = (cloud: Cloud, folder: string) =>
  `spyria setup --cloud ${cloud}${folder === join(homedir(), `spyria-${cloud}`) ? '' : ` --folder ${folder}`}`

export const hostUpdateStepsOf = (cloud: Cloud, accessCommand: string) =>
  cloud === 'azure'
    ? `When Spyria asks you to update that host, save the update command it shows as update.sh in the current folder, then run there: ${accessCommand}`
    : `When Spyria asks you to update that host, open a shell on it with ${accessCommand}${cloud === 'aws' ? ' (it needs the Session Manager plugin of the AWS CLI)' : ''}, run sudo -i, then paste the update command it shows.`

const outputsIn = (folder: string, tofu: string) =>
  JSON.parse(
    Bun.spawnSync([tofu, 'output', '-json'], { cwd: folder, stdout: 'pipe' }).stdout.toString() || '{}',
  ) as Record<string, { value: unknown }>

const run = (folder: string, command: string[]) =>
  Bun.spawnSync(command, { cwd: folder, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' }).exitCode

const pinnedCosignCheckOf =
  (version: string): SignatureCheck =>
  async (checksums, bundle) =>
    cosignCheckOf(version, await toolPathOf('cosign'))(checksums, bundle)

type ReleaseChecks = {
  download?: (version: string) => AssetDownload
  verify?: (version: string) => SignatureCheck
  warn?: (message: string) => void
}
type ReleasedModules = { rootModule: string; bundle?: TofuBundleFiles; lockfile?: string }

export const initCommandFollowing = ({ lockfile }: ReleasedModules) => [
  'init',
  '-input=false',
  ...(lockfile === undefined ? ['-upgrade'] : []),
]

export const releasedModulesOf = async (
  cloud: Cloud,
  version: string,
  { download = downloadFrom, verify = pinnedCosignCheckOf, warn = say.warn }: ReleaseChecks = {},
): Promise<ReleasedModules> => {
  const assets = await releaseAssetsOf(version, {
    download: download(version),
    verify: verify(version),
    isSignatureChecked: true,
  })
  if (!assets.isListed(tofuBundleName)) {
    warn(
      `Spyria ${version} was published without its OpenTofu bundle, so main.tf takes its modules from GitHub at v${version}, which nothing verifies`,
    )
    return { rootModule: rootModuleOf(cloud, version) }
  }
  const bundle = tofuBundleFilesOf(await assets.verified(tofuBundleName))
  return {
    rootModule: bundledRootModuleOf(bundle, cloud, version),
    bundle,
    lockfile: bundledLockfileOf(bundle, cloud),
  }
}

const writeReleasedModules = (folder: string, { rootModule, bundle, lockfile }: ReleasedModules) => {
  if (bundle) writeTofuBundle(folder, bundle)
  else removeTofuBundle(folder)
  if (lockfile !== undefined) writeLockfile(folder, lockfile)
  writeFileSync(join(folder, 'main.tf'), rootModule)
}

const deployedVersionIn = (folder: string, tofu: string) => {
  const output = Bun.spawnSync([tofu, 'output', '-raw', 'spyria_version'], {
    cwd: folder,
    stdout: 'pipe',
    stderr: 'ignore',
  })
  return output.exitCode === 0 ? output.stdout.toString().trim() : ''
}

const keepStateInTheCloud = (
  folder: string,
  cloud: Cloud,
  variables: TfVariables,
  runner: CommandRunner,
): TfVariables => {
  if (hasOwnBackend(folder)) {
    say.note('This folder names its own OpenTofu backend, so Spyria upgrades from spyria setup only.')
    return variables
  }
  const backend = stateBackendOf(cloud, variables, {
    read: runner.read,
    run: runner.runInTerminal,
    check: runner.succeeds,
    wait: (milliseconds) => Bun.sleepSync(milliseconds),
  })
  writeFileSync(join(folder, stateFileName), backendFileOf(cloud, backend))
  const admins = variables.secret_admin_object_ids
  const keepsSecretAdmins = cloud !== 'azure' || (Array.isArray(admins) && admins.length > 0)
  return {
    ...variables,
    state_backend: JSON.stringify(backend),
    ...(!keepsSecretAdmins && { secret_admin_object_ids: [signedInPrincipalOf(runner.read).id] }),
  }
}

export const setupCloud = async (
  flags: Flags,
  cloud: Cloud,
  {
    environment = process.env,
    runner = commandRunner,
    release = {},
    tofuPath = () => toolPathOf('tofu'),
  }: {
    environment?: ProcessEnvironment
    runner?: CommandRunner
    release?: ReleaseChecks
    tofuPath?: () => Promise<string>
  } = {},
) => {
  const isUnattended = flags.switches.has('unattended')
  const asker = askerOf(flags, isUnattended, environment)
  for (const [name, value] of Object.entries(quietCloudCommandLines)) process.env[name] ??= value
  say.title(`Set up Spyria on ${cloudNames[cloud]}`)
  const folder = installFolderOf({
    ...flags,
    values: {
      ...flags.values,
      folder: asker.ask(
        'folder',
        'Folder of the OpenTofu configuration',
        markedCloudOf(process.cwd()) === cloud ? process.cwd() : `~/spyria-${cloud}`,
      ),
    },
  })
  assertFolderFor(folder, cloud)
  const setupCommand = setupCommandOf(cloud, folder)
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  chmodSync(folder, 0o700)
  const variablesFile = join(folder, 'terraform.tfvars')
  const existing = existsSync(variablesFile) ? tfVariablesFrom(readFileSync(variablesFile, 'utf8')) : {}
  const was = (name: string) => stringOf(existing[name])
  if (Object.keys(existing).length > 0) say.note(`Setting up ${folder} again: its answers are the defaults.`)
  const version =
    flags.values.version || was('spyria_version') || (cliVersion === 'dev' ? await latestVersion() : cliVersion)
  const hostname = asker
    .require('hostname', 'Hostname of Spyria, for example spyria.example.com', was('hostname'))
    .toLowerCase()
  const size = asker.choose('size', 'Size', sizes, choiceOf(sizes, was('size')))
  const cloudVariables = cloudVariablesOf(cloud, asker, existing, runner)
  const organizations = organizationsOf(
    { ...asker, isUnattended },
    existing.organizations === undefined ? undefined : stringOf(existing.organizations),
    Object.keys(existing).length === 0,
  )
  let variables: TfVariables = {
    ...existing,
    hostname,
    spyria_version: version,
    size,
    ...cloudVariables,
    organizations,
    ...billingVariablesOf(asker, existing, { hostname, organizations, isUnattended }),
    enterprise_url: enterpriseUrlOf(environment, was('enterprise_url')),
    ...legalLinksOf(environment, was),
    created_hosts: createdHostsOf(asker, existing, hasOwnBackend(folder)),
    ...mailVariablesOf(asker, existing, isUnattended),
  }
  say.blank()
  const modules = await releasedModulesOf(cloud, version, release)
  writeFileSync(join(folder, markerFile), `${cloud}\n`)
  writeReleasedModules(folder, modules)
  writeFileSync(variablesFile, tfVariablesOf(variables), { mode: 0o600 })
  chmodSync(variablesFile, 0o600)
  say.success(
    `Wrote main.tf (modules of Spyria ${version}${modules.bundle ? ', in tofu/' : ''}) and terraform.tfvars in ${folder}`,
  )
  say.note('Only you can read this folder, since the OpenTofu state it will hold carries every secret.')
  if (flags.switches.has('no-start')) return
  say.step(`Fetching OpenTofu ${pinnedTools.tofu.version} into ${toolsFolder}, unless it is there already`)
  const tofu = await tofuPath()
  signInTo(cloud, isUnattended, runner)
  if (cloud === 'azure')
    variables = { ...variables, subscription_id: preparedAzureSubscription(String(variables.subscription_id), runner) }
  variables = keepStateInTheCloud(folder, cloud, variables, runner)
  writeFileSync(variablesFile, tfVariablesOf(variables), { mode: 0o600 })
  say.step('Initializing OpenTofu')
  if (run(folder, [tofu, 'init', '-input=false', '-migrate-state', '-force-copy']) !== 0)
    throw new Error('tofu init failed')
  const deployedVersion = deployedVersionIn(folder, tofu)
  if (!flags.values.version && isNewerVersion(deployedVersion, version)) {
    say.note(`Spyria ${deployedVersion} runs, upgraded from Workspace settings: this folder follows it.`)
    variables = { ...variables, spyria_version: deployedVersion }
    const deployedModules = await releasedModulesOf(cloud, deployedVersion, release)
    writeReleasedModules(folder, deployedModules)
    writeFileSync(variablesFile, tfVariablesOf(variables), { mode: 0o600 })
    if (run(folder, [tofu, ...initCommandFollowing(deployedModules)]) !== 0) throw new Error('tofu init failed')
  }
  if (typeof variables.state_backend === 'string' && !hasOwnBackend(folder))
    clearStaleStateLock({
      cloud,
      backend: JSON.parse(variables.state_backend),
      variables,
      runner,
      folder,
      tofu,
      retryCommand: setupCommand,
      confirm: isUnattended
        ? undefined
        : (question) => asker.choose('release-lock', question, ['yes', 'no'], 'yes') === 'yes',
      forceUnlock: (id) => run(folder, [tofu, 'force-unlock', '-force', id]) === 0,
    })
  say.blank()
  say.step('Applying the OpenTofu configuration')
  if (run(folder, [tofu, 'apply', '-input=false', ...(isUnattended ? ['-auto-approve'] : [])]) !== 0)
    throw new Error(
      `tofu apply failed: fix the cause shown above and run ${setupCommand} again; it picks up where it stopped`,
    )
  if (cloud === 'gcp') removeGoogleDefaultNetwork(String(variables.project), runner)
  const outputs = outputsIn(folder, tofu)
  const bindsLater = cloud !== 'gcp' && !variables.binds_hostname
  const records = (outputs.dns_records?.value ?? []) as DnsRecord[]
  const runtimeHostLines = [
    'A runtime host VM pairs with it when you create it.',
    ...(outputs.runtime_host_access_command?.value
      ? [hostUpdateStepsOf(cloud, String(outputs.runtime_host_access_command.value))]
      : []),
  ]
  say.blank()
  say.success(`Spyria ${variables.spyria_version} runs at ${outputs.origin_url?.value}`)
  if (isUnattended) {
    say.line(
      [
        ...(records.length > 0 ? ['Create these DNS records first:', ...recordLinesOf(records)] : []),
        ...(cloud === 'azure' && outputs.certificate_command?.value
          ? [`Then serve it over HTTPS with: ${outputs.certificate_command.value}`]
          : []),
        ...(bindsLater ? [`Once the records exist, run ${setupCommand} --bind-hostname yes.`] : []),
        `Create the first workspace from this setup link, which works once: ${outputs.setup_link?.value}`,
        ...runtimeHostLines,
      ].join('\n'),
    )
    return
  }
  await finishHttps({
    hostname: String(variables.hostname),
    setupCommand,
    records,
    needsBinding: bindsLater && !asker.given('bind-hostname'),
    bindHostname: () => {
      variables = { ...variables, binds_hostname: true }
      writeFileSync(variablesFile, tfVariablesOf(variables), { mode: 0o600 })
      if (run(folder, [tofu, 'apply', '-input=false', '-auto-approve']) !== 0)
        throw new Error(
          `Binding the hostname failed: fix the cause shown above and run ${setupCommand} again; it picks up where it stopped`,
        )
    },
    certificateCommand: () => String(outputsIn(folder, tofu).certificate_command?.value ?? ''),
    runCertificateCommand: runner.runInTerminal,
    setupLink: () => String(outputsIn(folder, tofu).setup_link?.value ?? ''),
    openSetupLink: (link) => {
      const opener = process.platform === 'darwin' ? 'open' : 'xdg-open'
      if (
        runner.isInstalled(opener) &&
        asker.choose('open', 'Open it in your browser now', ['yes', 'no'], 'yes') === 'yes'
      )
        runner.runInTerminal([opener, link])
    },
  })
  say.blank()
  say.note(runtimeHostLines.join('\n'))
}

export const operatorSettingsInCloud = async (
  flags: Flags,
  cloud: Cloud,
  tofuPath: () => Promise<string> = () => toolPathOf('tofu'),
  { forNewWorkspace = false } = {},
): Promise<OperatorSettings> => {
  const folder = installFolderOf({
    ...flags,
    values: { folder: markedCloudOf(process.cwd()) === cloud ? process.cwd() : `~/spyria-${cloud}`, ...flags.values },
  })
  if (markedCloudOf(folder) !== cloud)
    throw new Error(`${folder} holds no Spyria on ${cloudNames[cloud]}: pass --folder with the folder of its setup`)
  const variablesFile = join(folder, 'terraform.tfvars')
  if (forNewWorkspace && existsSync(variablesFile))
    assertServesSeveralOrganizations(
      stringOf(tfVariablesFrom(readFileSync(variablesFile, 'utf8')).organizations),
      setupCommandOf(cloud, folder),
    )
  const outputs = outputsIn(folder, await tofuPath())
  const origin = String(outputs.origin_url?.value ?? '')
  const key = String(outputs.workspace_link_key?.value ?? '')
  if (!origin || !key)
    throw new Error(
      `This install predates workspace links: run ${setupCommandOf(cloud, folder)} to update it, then try again`,
    )
  return { origin, key }
}
