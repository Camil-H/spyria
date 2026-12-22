import { randomBytes } from 'node:crypto'

export type Environment = Record<string, string>

export const secretNames = [
  'SPYRIA_TOKEN_SECRET',
  'SPYRIA_SECRETS_KEY',
  'SPYRIA_SETUP_TOKEN',
  'SPYRIA_GATEWAY_ADMIN_PASSWORD',
  'SPYRIA_GATEWAY_ENCRYPTION_KEY',
  'SPYRIA_GATEWAY_SETUP_TOKEN',
  'SPYRIA_GATEWAY_DB_PASSWORD',
  'SPYRIA_POSTGRES_PASSWORD',
  'SPYRIA_ZERO_ADMIN_PASSWORD',
  'SPYRIA_UPDATER_TOKEN',
] as const
const claimCodeAlphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const installHostTokenLength = 16
const unbiasedByteLimit = 256 - (256 % claimCodeAlphabet.length)
const deploymentPattern = /^[a-z0-9][a-z0-9-]{0,40}$/

const newSecret = () => randomBytes(32).toString('hex')

export const newInstallHostToken = () => {
  let token = ''
  while (token.length < installHostTokenLength)
    for (const byte of randomBytes(installHostTokenLength * 2))
      if (byte < unbiasedByteLimit && token.length < installHostTokenLength)
        token += claimCodeAlphabet[byte % claimCodeAlphabet.length]
  return token
}

export const isDeploymentName = (name: string) => deploymentPattern.test(name)

const assignmentPattern = /^\s*(export\s+)?([A-Za-z_]\w*)\s*=(.*)$/
const quotedValuePattern = /^\s*(['"])(.*?)\1(\s+#.*)?\s*$/
const inlineCommentPattern = /\s+#.*$/

const assignmentOf = (line: string) => {
  const [, exported = '', name, rest = ''] = line.match(assignmentPattern) ?? []
  if (!name) return undefined
  const [, , quotedValue, quotedComment = ''] = rest.match(quotedValuePattern) ?? []
  if (quotedValue !== undefined) return { exported, name, value: quotedValue, comment: quotedComment }
  const comment = rest.match(inlineCommentPattern)?.[0] ?? ''
  return { exported, name, value: rest.slice(0, rest.length - comment.length).trim(), comment }
}

export const parseEnvironment = (text: string): Environment =>
  Object.fromEntries(
    text
      .split(/\r?\n/)
      .map(assignmentOf)
      .filter((assignment) => assignment !== undefined)
      .map(({ name, value }) => [name, value]),
  )

const storable = (environment: Environment) => {
  for (const [name, value] of Object.entries(environment))
    if (/[\n\r']/.test(value)) throw new Error(`${name} cannot hold a quote or span lines`)
  return environment
}

export const serializeEnvironment = (environment: Environment, previousText = '') => {
  const unwritten = new Map(Object.entries(storable(environment)).filter(([, value]) => value !== ''))
  const assignmentLineOf = (name: string, exported = '', comment = '') => {
    const line = `${exported}${name}='${unwritten.get(name)}'${comment}`
    unwritten.delete(name)
    return line
  }
  const previousLines = previousText === '' ? [] : previousText.replace(/\r?\n$/, '').split(/\r?\n/)
  const rewrittenLines = previousLines.flatMap((line) => {
    const assignment = assignmentOf(line)
    if (!assignment) return [line]
    if (!unwritten.has(assignment.name)) return []
    return [assignmentLineOf(assignment.name, assignment.exported, assignment.comment)]
  })
  const addedLines = [...unwritten.keys()].map((name) => assignmentLineOf(name))
  return [...rewrittenLines, ...addedLines].map((line) => `${line}\n`).join('')
}

type InstallMachine = { installFolder: string; installUser: string; dockerGroup: string }

export const updaterSettingsOf = (
  existing: Environment,
  { installFolder, installUser, dockerGroup }: InstallMachine,
): Environment => ({
  SPYRIA_UPDATER_TOKEN: existing.SPYRIA_UPDATER_TOKEN || newSecret(),
  SPYRIA_INSTALL_FOLDER: installFolder,
  SPYRIA_INSTALL_USER: existing.SPYRIA_INSTALL_USER || installUser,
  SPYRIA_DOCKER_GROUP: existing.SPYRIA_DOCKER_GROUP || dockerGroup,
})

export const withSecrets = (existing: Environment): Environment => ({
  ...Object.fromEntries(secretNames.map((name) => [name, existing[name] || newSecret()])),
  SPYRIA_GATEWAY_ADMIN_USER: existing.SPYRIA_GATEWAY_ADMIN_USER || `admin-${randomBytes(4).toString('hex')}`,
})

export const httpsModes = ['tunnel', 'direct', 'proxy'] as const
export type HttpsMode = (typeof httpsModes)[number]

export type StripeBilling = {
  secretKey: string
  webhookSecret: string
  teamMonthlyLookupKey: string
  teamYearlyLookupKey: string
  runtimeSmallLookupKey: string
  runtimeMediumLookupKey: string
  runtimeLargeLookupKey: string
  runtimeHoursSmall: string
  runtimeHoursMedium: string
  runtimeHoursLarge: string
  runtimeTrialDays: string
}

export type SetupAnswers = InstallMachine & {
  deployment: string
  https: HttpsMode
  version: string
  images: string
  origin: string
  tunnelToken?: string
  runsHost: boolean
  instanceApps: {
    google?: { clientId: string; clientSecret: string }
    microsoft?: { clientId: string; clientSecret: string }
    oidc?: { issuer: string; clientId: string; clientSecret: string }
  }
  organizations: 'one' | 'several'
  stripeBilling?: StripeBilling
  mail?: { smtpUrl: string; from: string }
  localPort: number
  pairingCode?: string
}

const pairingAddressPattern = new RegExp(`(https?://[^\\s/]+)/h/([${claimCodeAlphabet}]{8,})`, 'g')
const personalFlagPattern = /(^|\s)--personal(\s|$)/
const hostClaimUrlOf = (code: string) => `http://server:3000/h/${code}`

export const pairingCodeOf = (command: string, origin: string) => {
  const [, commandOrigin, code] = [...command.matchAll(pairingAddressPattern)].at(-1) ?? []
  if (!code)
    throw new Error('This is not the command of Add runtime host: it ends with an address holding /h/ and a code')
  if (personalFlagPattern.test(command))
    throw new Error("This command adds a member's own machine: take the one of Add runtime host")
  if (commandOrigin !== origin) throw new Error(`This command pairs with ${commandOrigin}, not with ${origin}`)
  return code
}

const hostPairingOf = (answers: SetupAnswers, existing: Environment) => {
  if (!answers.runsHost) return { SPYRIA_INSTALL_HOST_TOKEN: '', SPYRIA_HOST_CLAIM_URL: '' }
  if (answers.pairingCode)
    return { SPYRIA_INSTALL_HOST_TOKEN: '', SPYRIA_HOST_CLAIM_URL: hostClaimUrlOf(answers.pairingCode) }
  if (existing.SPYRIA_HOST_CLAIM_URL && !existing.SPYRIA_INSTALL_HOST_TOKEN)
    return { SPYRIA_INSTALL_HOST_TOKEN: '', SPYRIA_HOST_CLAIM_URL: existing.SPYRIA_HOST_CLAIM_URL }
  const installHostToken = existing.SPYRIA_INSTALL_HOST_TOKEN || newInstallHostToken()
  return { SPYRIA_INSTALL_HOST_TOKEN: installHostToken, SPYRIA_HOST_CLAIM_URL: hostClaimUrlOf(installHostToken) }
}

const forwardedForHops = /^x-forwarded-for:[1-3]$/

const trustedProxyOf = (https: HttpsMode, tunnelToken: string | undefined, existing: Environment) => {
  if (tunnelToken) return 'cloudflare'
  if (https === 'direct') return 'x-forwarded-for:1'
  if (https === 'tunnel') return ''
  const kept = existing.SPYRIA_HTTPS === 'proxy' ? existing.SPYRIA_TRUSTED_PROXY : undefined
  return kept && forwardedForHops.test(kept) ? kept : 'x-forwarded-for:1'
}

export const environmentOf = (answers: SetupAnswers, existing: Environment = {}): Environment => {
  if (!isDeploymentName(answers.deployment))
    throw new Error('The deployment name takes lowercase letters, digits and dashes')
  if (!answers.origin.startsWith('https://')) throw new Error('The address of Spyria must start with https://')
  const secrets = withSecrets(existing)
  const servesDirectly = answers.https === 'direct'
  const tunnelToken = answers.https === 'tunnel' ? answers.tunnelToken : undefined
  const profiles = [
    ...(answers.runsHost ? ['host'] : []),
    ...(tunnelToken ? ['cloudflare'] : []),
    ...(servesDirectly ? ['direct'] : []),
  ]
  return storable({
    ...existing,
    SPYRIA_DEPLOYMENT: answers.deployment,
    SPYRIA_VERSION: answers.version,
    SPYRIA_IMAGES: answers.images,
    SPYRIA_APP_ORIGIN: answers.origin,
    SPYRIA_LOCAL_PORT: String(answers.localPort),
    ...secrets,
    ...updaterSettingsOf({ ...existing, SPYRIA_DOCKER_GROUP: '' }, answers),
    ...hostPairingOf(answers, existing),
    COMPOSE_PROFILES: profiles.join(','),
    SPYRIA_HTTPS: answers.https,
    SPYRIA_TRUSTED_PROXY: trustedProxyOf(answers.https, tunnelToken, existing),
    CLOUDFLARE_TUNNEL_TOKEN: tunnelToken ?? '',
    SPYRIA_GOOGLE_CLIENT_ID: answers.instanceApps.google?.clientId ?? '',
    SPYRIA_GOOGLE_CLIENT_SECRET: answers.instanceApps.google?.clientSecret ?? '',
    SPYRIA_MICROSOFT_CLIENT_ID: answers.instanceApps.microsoft?.clientId ?? '',
    SPYRIA_MICROSOFT_CLIENT_SECRET: answers.instanceApps.microsoft?.clientSecret ?? '',
    SPYRIA_OIDC_ISSUER: answers.instanceApps.oidc?.issuer ?? '',
    SPYRIA_OIDC_CLIENT_ID: answers.instanceApps.oidc?.clientId ?? '',
    SPYRIA_OIDC_CLIENT_SECRET: answers.instanceApps.oidc?.clientSecret ?? '',
    SPYRIA_ORGANIZATIONS: answers.organizations,
    SPYRIA_BILLING: answers.stripeBilling ? 'stripe' : '',
    SPYRIA_STRIPE_SECRET_KEY: answers.stripeBilling?.secretKey ?? '',
    SPYRIA_STRIPE_WEBHOOK_SECRET: answers.stripeBilling?.webhookSecret ?? '',
    SPYRIA_STRIPE_TEAM_MONTHLY_LOOKUP_KEY: answers.stripeBilling?.teamMonthlyLookupKey ?? '',
    SPYRIA_STRIPE_TEAM_YEARLY_LOOKUP_KEY: answers.stripeBilling?.teamYearlyLookupKey ?? '',
    SPYRIA_STRIPE_RUNTIME_SMALL_LOOKUP_KEY: answers.stripeBilling?.runtimeSmallLookupKey ?? '',
    SPYRIA_STRIPE_RUNTIME_MEDIUM_LOOKUP_KEY: answers.stripeBilling?.runtimeMediumLookupKey ?? '',
    SPYRIA_STRIPE_RUNTIME_LARGE_LOOKUP_KEY: answers.stripeBilling?.runtimeLargeLookupKey ?? '',
    SPYRIA_RUNTIME_HOURS_SMALL: answers.stripeBilling?.runtimeHoursSmall ?? '',
    SPYRIA_RUNTIME_HOURS_MEDIUM: answers.stripeBilling?.runtimeHoursMedium ?? '',
    SPYRIA_RUNTIME_HOURS_LARGE: answers.stripeBilling?.runtimeHoursLarge ?? '',
    SPYRIA_RUNTIME_TRIAL_DAYS: answers.stripeBilling?.runtimeTrialDays ?? '',
    SPYRIA_SMTP_URL: answers.mail?.smtpUrl ?? '',
    SPYRIA_MAIL_FROM: answers.mail?.from ?? '',
  })
}
