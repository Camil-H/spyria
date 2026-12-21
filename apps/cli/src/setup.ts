import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import bifrostConfig from '../../../deploy/bifrost.json'
import caddyfile from '../../../deploy/Caddyfile' with { type: 'text' }
import composeFile from '../../../deploy/compose.prod.yml' with { type: 'text' }
import { cloudflareApi, createTunnel } from './cloudflare.ts'
import {
  assertNoOtherProjectIn,
  assertPostgresRuns,
  backup,
  dataVolumesOnThisMachineOf,
  forgetEarlierHostPairing,
  installFolderOf,
  readEnvironment,
  releaseFilesOf,
  startStack,
  writeEnvironment,
  writeReleaseFiles,
} from './commands.ts'
import { environmentFileOf, installMachineOf, operatorCommandOf, readCompose } from './compose.ts'
import { assertServesDirectly, type DirectHttpsProbes, directHttpsProbesOfThisMachine } from './direct-https.ts'
import { type AzRunner, isAzSignedIn, registerEntraApp, runAz } from './entra.ts'
import {
  type Environment,
  environmentOf,
  type HttpsMode,
  httpsModes,
  isDeploymentName,
  pairingCodeOf,
  type SetupAnswers,
  secretNames,
} from './environment.ts'
import { askerOf, type Flags, type ProcessEnvironment, secretVariables } from './flags.ts'
import { cliVersion, defaultImages, latestVersion } from './release.ts'
import {
  type Asker,
  mailFromQuestion,
  mailGuide,
  organizationsOf,
  removal,
  smtpUrlOf,
  stripeBillingOf,
} from './setup-steps.ts'
import { say } from './terminal.ts'

const googleClientIdPattern = /^[\w-]+\.apps\.googleusercontent\.com$/
const guidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const hostnamePattern = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/

const localPortOf = (given: string) => {
  const port = Number(given)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port takes a port number from 1 to 65535')
  return port
}

const setupFlags = new Set([
  ...['folder', 'name', 'port', 'hostname', 'https', 'host', 'no-host', 'version', 'images', 'no-start', 'unattended'],
  ...['google-client-id', 'microsoft-client-id', 'oidc-issuer', 'oidc-client-id', 'mail-from', 'organizations'],
  ...['billing', 'stripe-team-monthly-lookup-key', 'stripe-team-yearly-lookup-key'],
  ...['stripe-runtime-small-lookup-key', 'stripe-runtime-medium-lookup-key', 'stripe-runtime-large-lookup-key'],
  ...['runtime-hours-small', 'runtime-hours-medium', 'runtime-hours-large', 'runtime-trial-days'],
])

const assertSetupFlags = (flags: Flags) => {
  const unknown = [...Object.keys(flags.values), ...flags.switches].find((name) => !setupFlags.has(name))
  if (unknown) throw new Error(`--${unknown} is not a setup flag: spyria --help lists them`)
}

const hostnameOf = (origin = '') => URL.parse(origin)?.hostname ?? ''

const runsHostOf = (flags: Flags, existingProfiles: string | undefined) =>
  flags.switches.has('host') ||
  (!flags.switches.has('no-host') && (existingProfiles === undefined || existingProfiles.split(',').includes('host')))

const workspaceExistsInRunningStack = (folder: string) => {
  if (Bun.which('docker', { PATH: process.env.PATH ?? '' }) === null) return undefined
  const answer = readCompose(folder, operatorCommandOf(['has-workspace']))
  const output = answer.output.trim()
  if (answer.exitCode !== 0 || (output !== 'yes' && output !== 'no')) return undefined
  return output === 'yes'
}

const assertNoEarlierData = (folder: string, deployment: string, dataVolumes: string[]) => {
  if (dataVolumes.length > 0)
    throw new Error(
      `This machine holds the data of an earlier deployment named ${deployment} (${dataVolumes.join(', ')}), but ${folder} has no .env with its secrets: put back the .env you copied off the machine with your backups and run setup again, choose another deployment name with --name, or, to start over without that data, remove it with docker volume rm ${dataVolumes.join(' ')}`,
    )
}

const addRuntimeHostGuide =
  "this machine's runtime host pairs with the command an admin gets from Workspace settings > Runtimes > Add runtime host"

const pairingCodeFor = (
  asker: Asker,
  { folder, origin, existing, runsHost }: { folder: string; origin: string; existing: Environment; runsHost: boolean },
  workspaceExistsIn: (folder: string) => boolean | undefined,
) => {
  if (!runsHost) return undefined
  const variable = secretVariables['host-claim-url']
  if (asker.given('host-claim-url')) return pairingCodeOf(asker.requireSecret('host-claim-url', ''), origin)
  const turnsHostOn = existing.COMPOSE_PROFILES !== undefined && !existing.COMPOSE_PROFILES.split(',').includes('host')
  if (!turnsHostOn) return undefined
  const hasWorkspace = workspaceExistsIn(folder)
  if (hasWorkspace === false) return undefined
  if (hasWorkspace === undefined) {
    if (asker.isUnattended)
      throw new Error(
        `Setup cannot tell whether a workspace exists, since Spyria does not answer: start it with spyria compose up -d and run setup again, or set ${variable} to the command of Add runtime host`,
      )
    say.warn(
      `Spyria does not answer, so setup cannot tell whether a workspace exists. Once one exists, ${addRuntimeHostGuide}.`,
    )
    const command = asker.secret('host-claim-url', 'Command of Add runtime host (empty if no workspace exists yet)')
    return command ? pairingCodeOf(command, origin) : undefined
  }
  say.note(`A workspace exists, so ${addRuntimeHostGuide}.`)
  return pairingCodeOf(asker.requireSecret('host-claim-url', 'Command of Add runtime host'), origin)
}

type AccountApp = { clientId: string; clientSecret: string }
type SavedAccountApp = { clientId?: string; clientSecret?: string }
type AccountProvider = 'google' | 'microsoft'

const instanceClientIdOf = (asker: Asker, provider: AccountProvider, origin: string, existing: SavedAccountApp) => {
  const guide =
    provider === 'google'
      ? `Sign-in with any Google account, Gmail included, through an app of this Spyria (optional). In Google Cloud > APIs & Services > Credentials (https://console.cloud.google.com/apis/credentials), create an OAuth client of type Web application with the redirect URI ${origin}/auth/callback, and an External consent screen asking for openid, email and profile.`
      : `Sign-in with Microsoft work, school or personal accounts through an app of this Spyria (optional). In Microsoft Entra > App registrations (https://entra.microsoft.com), register an app for Accounts in any organizational directory and personal Microsoft accounts, with the web redirect URI ${origin}/auth/callback, then create a client secret. Or answer create to register it now with az.`
  if (!asker.isUnattended && existing.clientId === undefined) {
    say.blank()
    say.note(guide)
  }
  return asker.ask(
    `${provider}-client-id`,
    `${provider === 'google' ? 'Google' : 'Microsoft'} client id (empty to skip${existing.clientId ? ', - to remove' : ''})`,
    existing.clientId ?? '',
  )
}

const instanceAppOf = (
  asker: Asker,
  provider: AccountProvider,
  clientId: string,
  existing: SavedAccountApp,
): AccountApp | undefined => {
  if (clientId === '' || clientId === removal) return undefined
  const flagPrefix = `${provider}-client`
  const pattern = provider === 'google' ? googleClientIdPattern : guidPattern
  if (!pattern.test(clientId))
    throw new Error(
      `${clientId} is not a ${provider === 'google' ? 'Google OAuth' : 'Microsoft application'} client id`,
    )
  const savedSecret = clientId === existing.clientId ? (existing.clientSecret ?? '') : ''
  const clientSecret = asker.secret(
    `${flagPrefix}-secret`,
    savedSecret ? 'Client secret (empty keeps the saved one)' : 'Client secret',
    savedSecret,
  )
  if (clientSecret === '') throw new Error(`${secretVariables[`${flagPrefix}-secret`]} is required`)
  return { clientId, clientSecret }
}

const registeredMicrosoftAppOf = (origin: string, existing: SavedAccountApp, az: AzRunner): AccountApp => {
  const entra = registerEntraApp({ origin, savedClientId: existing.clientId }, az)
  const clientSecret = entra.clientSecret ?? (entra.clientId === existing.clientId ? existing.clientSecret : undefined)
  if (!clientSecret)
    throw new Error(
      `Microsoft Entra already holds the app ${entra.name} (client id ${entra.clientId}), whose secret this install does not have: give its client id and a new client secret of it instead of create`,
    )
  return { clientId: entra.clientId, clientSecret }
}

const savedAppOf = ({ clientId, clientSecret }: SavedAccountApp) =>
  clientId && clientSecret ? { clientId, clientSecret } : undefined

const oidcAccountAppOf = (asker: Asker, origin: string, existing: Environment) => {
  const savedIssuer = existing.SPYRIA_OIDC_ISSUER
  if (!asker.isUnattended && savedIssuer === undefined) {
    say.blank()
    say.note(
      `Sign-in with accounts of another OIDC provider through an app of this Spyria (optional). Register a client there with the redirect URI ${origin}/auth/callback and the scopes openid, email and profile.`,
    )
  }
  const issuer = asker.ask(
    'oidc-issuer',
    `OIDC issuer URL, for example https://login.example.com (empty to skip${savedIssuer ? ', - to remove' : ''})`,
    savedIssuer ?? '',
  )
  if (issuer === '' || issuer === removal) return undefined
  if (URL.parse(issuer)?.protocol !== 'https:') throw new Error(`${issuer} is not an https address`)
  const clientId = asker.require('oidc-client-id', 'OIDC client id', existing.SPYRIA_OIDC_CLIENT_ID ?? '')
  const isSavedApp = issuer === savedIssuer && clientId === existing.SPYRIA_OIDC_CLIENT_ID
  const savedSecret = isSavedApp ? (existing.SPYRIA_OIDC_CLIENT_SECRET ?? '') : ''
  const clientSecret = asker.secret(
    'oidc-client-secret',
    savedSecret ? 'Client secret (empty keeps the saved one)' : 'Client secret',
    savedSecret,
  )
  if (clientSecret === '') throw new Error(`${secretVariables['oidc-client-secret']} is required`)
  return { issuer, clientId, clientSecret }
}

const mailOf = (asker: Asker, existing: Environment) => {
  const savedFrom = existing.SPYRIA_MAIL_FROM
  if (!asker.isUnattended && savedFrom === undefined) {
    say.blank()
    say.note(mailGuide)
  }
  const from = asker.ask(
    'mail-from',
    `${mailFromQuestion} (empty to skip${savedFrom ? ', - to remove' : ''})`,
    savedFrom ?? '',
  )
  if (from === '' || from === removal) return undefined
  return { smtpUrl: smtpUrlOf(asker, existing.SPYRIA_SMTP_URL ?? ''), from }
}

const httpsQuestion =
  "How will people reach Spyria? tunnel goes through Cloudflare with no open port; direct serves HTTPS itself on ports 80 and 443, which must be reachable from the internet; proxy serves plain HTTP on this machine's local port for your own reverse proxy, which serves HTTPS"

const switchingLinesOf = (existing: Environment, https: HttpsMode, deployment: string) => {
  if (https !== 'tunnel' && existing.CLOUDFLARE_TUNNEL_TOKEN)
    return [
      'The Cloudflare tunnel of this deployment stops and its token leaves .env.',
      `The tunnel ${deployment}-${hostnameOf(existing.SPYRIA_APP_ORIGIN)} and its DNS record stay in Cloudflare: in DNS > Records, replace the CNAME record of the hostname with an A or AAAA record to an address that reaches ${https === 'direct' ? 'this machine' : 'your proxy'} from the internet, and delete the tunnel in Zero Trust > Networks > Tunnels.`,
    ]
  if (https !== 'direct' && existing.SPYRIA_HTTPS === 'direct')
    return [`Caddy stops; its certificates stay in the volume ${deployment}-caddy-data.`]
  return []
}

export const setup = async (
  flags: Flags,
  {
    cloudflareApiUrl = cloudflareApi,
    az = runAz,
    processEnvironment = process.env,
    workspaceExistsIn = workspaceExistsInRunningStack,
    dataVolumesOf = dataVolumesOnThisMachineOf,
    directHttpsProbes = directHttpsProbesOfThisMachine,
    forgetHostPairing = forgetEarlierHostPairing,
  }: {
    cloudflareApiUrl?: string
    az?: AzRunner
    processEnvironment?: ProcessEnvironment
    workspaceExistsIn?: (folder: string) => boolean | undefined
    dataVolumesOf?: (deployment: string) => string[]
    directHttpsProbes?: DirectHttpsProbes
    forgetHostPairing?: (folder: string, environment: Environment) => void
  } = {},
) => {
  const isUnattended = flags.switches.has('unattended')
  const asker: Asker = { ...askerOf(flags, isUnattended, processEnvironment), isUnattended }
  assertSetupFlags(flags)
  say.title('Set up Spyria on this machine')
  const folder = installFolderOf({
    ...flags,
    values: { ...flags.values, folder: asker.ask('folder', 'Install folder', installFolderOf(flags)) },
  })
  assertNoOtherProjectIn(folder)
  mkdirSync(join(folder, 'backups'), { recursive: true })
  const existing = existsSync(environmentFileOf(folder)) ? readEnvironment(folder) : {}
  if (Object.keys(existing).length > 0) say.note(`Setting up ${folder} again: its secrets are kept.`)
  const deployment = asker.ask('name', 'Deployment name', existing.SPYRIA_DEPLOYMENT ?? 'spyria')
  if (!isDeploymentName(deployment)) throw new Error('The deployment name takes lowercase letters, digits and dashes')
  const localPort = localPortOf(flags.values.port ?? existing.SPYRIA_LOCAL_PORT ?? '3300')

  const hostname = asker
    .require(
      'hostname',
      'Hostname of Spyria, for example spyria.example.com (on a domain of your Cloudflare account for a tunnel)',
      hostnameOf(existing.SPYRIA_APP_ORIGIN),
    )
    .toLowerCase()
  if (!hostnamePattern.test(hostname)) throw new Error(`${hostname} is not a hostname`)
  const origin = `https://${hostname}`
  const https = asker.choose('https', httpsQuestion, httpsModes, (existing.SPYRIA_HTTPS as HttpsMode) ?? 'tunnel')
  if (https === 'direct')
    await assertServesDirectly(
      hostname,
      { holdsPublicPortsAlready: existing.SPYRIA_HTTPS === 'direct' },
      directHttpsProbes,
    )
  const isFirstSetup = secretNames.every((name) => !existing[name])
  const organizations = organizationsOf(asker, existing.SPYRIA_ORGANIZATIONS, isFirstSetup)
  const stripeBilling = stripeBillingOf(asker, {
    origin,
    organizations,
    savedBilling: existing.SPYRIA_BILLING,
    saved: {
      secretKey: existing.SPYRIA_STRIPE_SECRET_KEY,
      webhookSecret: existing.SPYRIA_STRIPE_WEBHOOK_SECRET,
      teamMonthlyLookupKey: existing.SPYRIA_STRIPE_TEAM_MONTHLY_LOOKUP_KEY,
      teamYearlyLookupKey: existing.SPYRIA_STRIPE_TEAM_YEARLY_LOOKUP_KEY,
      runtimeSmallLookupKey: existing.SPYRIA_STRIPE_RUNTIME_SMALL_LOOKUP_KEY,
      runtimeMediumLookupKey: existing.SPYRIA_STRIPE_RUNTIME_MEDIUM_LOOKUP_KEY,
      runtimeLargeLookupKey: existing.SPYRIA_STRIPE_RUNTIME_LARGE_LOOKUP_KEY,
      runtimeHoursSmall: existing.SPYRIA_RUNTIME_HOURS_SMALL,
      runtimeHoursMedium: existing.SPYRIA_RUNTIME_HOURS_MEDIUM,
      runtimeHoursLarge: existing.SPYRIA_RUNTIME_HOURS_LARGE,
      runtimeTrialDays: existing.SPYRIA_RUNTIME_TRIAL_DAYS,
    },
  })
  const runsHost = runsHostOf(flags, existing.COMPOSE_PROFILES)
  const pairingCode = pairingCodeFor(asker, { folder, origin, existing, runsHost }, workspaceExistsIn)
  const keepsTunnel =
    https === 'tunnel' &&
    existing.CLOUDFLARE_TUNNEL_TOKEN !== undefined &&
    hostnameOf(existing.SPYRIA_APP_ORIGIN) === hostname
  const tunnelApiToken =
    https === 'tunnel'
      ? asker.secret(
          'cloudflare-token',
          `Cloudflare API token with Account > Cloudflare Tunnel > Edit, Zone > DNS > Edit and Zone > Zone > Read, used now and never stored${keepsTunnel ? ' (empty to keep the current tunnel)' : ''}`,
        )
      : ''
  if (https === 'tunnel' && !tunnelApiToken && !keepsTunnel)
    throw new Error('A Cloudflare API token is required to create the tunnel')

  const savedGoogleApp = {
    clientId: existing.SPYRIA_GOOGLE_CLIENT_ID,
    clientSecret: existing.SPYRIA_GOOGLE_CLIENT_SECRET,
  }
  const google = instanceAppOf(
    asker,
    'google',
    instanceClientIdOf(asker, 'google', origin, savedGoogleApp),
    savedGoogleApp,
  )
  const savedMicrosoftApp = {
    clientId: existing.SPYRIA_MICROSOFT_CLIENT_ID,
    clientSecret: existing.SPYRIA_MICROSOFT_CLIENT_SECRET,
  }
  const microsoftClientId = instanceClientIdOf(asker, 'microsoft', origin, savedMicrosoftApp)
  const createsMicrosoftApp = microsoftClientId === 'create'
  if (createsMicrosoftApp && !isAzSignedIn(az))
    throw new Error('Sign in with az login first, or register the app by hand')
  const microsoft = createsMicrosoftApp
    ? savedAppOf(savedMicrosoftApp)
    : instanceAppOf(asker, 'microsoft', microsoftClientId, savedMicrosoftApp)
  const oidc = oidcAccountAppOf(asker, origin, existing)
  const mail = mailOf(asker, existing)
  if (isFirstSetup) assertNoEarlierData(folder, deployment, dataVolumesOf(deployment))
  const version =
    flags.values.version ?? existing.SPYRIA_VERSION ?? (cliVersion === 'dev' ? await latestVersion() : cliVersion)
  let answers: SetupAnswers = {
    deployment,
    https,
    version,
    images: flags.values.images ?? existing.SPYRIA_IMAGES ?? defaultImages,
    origin,
    tunnelToken: keepsTunnel ? existing.CLOUDFLARE_TUNNEL_TOKEN : undefined,
    runsHost,
    pairingCode,
    ...installMachineOf(folder),
    instanceApps: { google, microsoft, oidc },
    organizations,
    stripeBilling,
    mail,
    localPort,
  }
  let environment = environmentOf(answers, existing)
  const releaseFiles =
    version === cliVersion || cliVersion === 'dev'
      ? { compose: composeFile, bifrost: `${JSON.stringify(bifrostConfig, null, 2)}\n`, caddyfile }
      : await releaseFilesOf(version)
  if (https === 'direct' && releaseFiles.caddyfile === undefined)
    throw new Error(`Spyria ${version} cannot serve HTTPS itself: choose --https tunnel, or a later version`)
  if (existing.SPYRIA_VERSION !== undefined && existing.SPYRIA_VERSION !== version) {
    say.step(`Backing up before changing from ${existing.SPYRIA_VERSION} to ${version}`)
    assertPostgresRuns(folder, 'run setup again')
    await backup(folder, flags)
  }
  if (
    runsHost &&
    existing.COMPOSE_PROFILES !== undefined &&
    environment.SPYRIA_HOST_CLAIM_URL !== existing.SPYRIA_HOST_CLAIM_URL
  )
    forgetHostPairing(folder, environment)

  let keptEnvironment: Environment = { SPYRIA_DEPLOYMENT: deployment, ...existing }
  const keepInEnvironment = (created: Partial<SetupAnswers>, createdNames: string[]) => {
    answers = { ...answers, ...created }
    environment = environmentOf(answers, environment)
    keptEnvironment = {
      ...keptEnvironment,
      ...Object.fromEntries(createdNames.map((name) => [name, environment[name] ?? ''])),
    }
    writeEnvironment(folder, keptEnvironment)
  }
  if (tunnelApiToken)
    keepInEnvironment(
      {
        tunnelToken: (
          await createTunnel({
            apiToken: tunnelApiToken,
            hostname,
            tunnelName: `${deployment}-${hostname}`,
            api: cloudflareApiUrl,
          })
        ).token,
      },
      ['CLOUDFLARE_TUNNEL_TOKEN'],
    )
  if (createsMicrosoftApp)
    keepInEnvironment(
      {
        instanceApps: { ...answers.instanceApps, microsoft: registeredMicrosoftAppOf(origin, savedMicrosoftApp, az) },
      },
      ['SPYRIA_MICROSOFT_CLIENT_ID', 'SPYRIA_MICROSOFT_CLIENT_SECRET'],
    )
  writeReleaseFiles(folder, releaseFiles)
  writeEnvironment(folder, environment)
  say.blank()
  say.success(
    `Wrote ${folder}: compose.yml, bifrost.json${https === 'direct' ? ', Caddyfile' : ''} and .env (readable by you only).`,
  )
  const switchingLines = switchingLinesOf(existing, https, deployment)
  if (switchingLines.length > 0) say.note(switchingLines.join('\n'))
  if (flags.switches.has('no-start')) return
  await startStack(folder, environment)
  const setupLink = readCompose(folder, operatorCommandOf(['setup-link']))
  say.blank()
  say.success(
    https === 'proxy'
      ? `Spyria ${version} answers on http://127.0.0.1:${localPort}: point your proxy for ${origin} at it`
      : `Spyria ${version} runs at ${origin}`,
  )
  say.line(
    [
      setupLink.exitCode === 0
        ? `Create the first workspace from this setup link, which works once: ${setupLink.output.trim()}\nTo make your organization's provider the only way in, choose it in Create a workspace, or later in Workspace settings › Single sign-on.`
        : '',
      answers.pairingCode
        ? 'This machine runs a runtime host: it joins the workspace whose admin made its command.'
        : answers.runsHost && setupLink.exitCode === 0
          ? 'This machine runs a runtime host: it joins the first workspace when you create it.'
          : '',
      'Then, in Workspace settings, open GitHub to connect it and work on repositories.',
      answers.organizations === 'one'
        ? 'This Spyria serves one organization: people join its workspace by invite.'
        : 'Each other organization gets its workspace from a link you print with spyria workspace-link.',
    ]
      .filter(Boolean)
      .join('\n'),
  )
}
