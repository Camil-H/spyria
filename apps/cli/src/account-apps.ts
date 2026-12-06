import type { Environment } from './environment.ts'
import { secretVariables } from './flags.ts'
import { type Asker, removal } from './setup-steps.ts'

const googleClientIdPattern = /^[\w-]+\.apps\.googleusercontent\.com$/
const guidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type AccountApp = { clientId: string; clientSecret: string }
export type SavedAccountApp = { clientId?: string; clientSecret?: string }
export type AccountProvider = 'google' | 'microsoft'

export const instanceClientIdOf = (
  asker: Asker,
  provider: AccountProvider,
  origin: string,
  existing: SavedAccountApp,
  canRegisterWithAz = true,
) => {
  const guide =
    provider === 'google'
      ? `Sign-in with any Google account, Gmail included, through an app of this Spyria (optional). In Google Cloud > APIs & Services > Credentials (https://console.cloud.google.com/apis/credentials), create an OAuth client of type Web application with the redirect URI ${origin}/auth/callback, and an External consent screen asking for openid, email and profile.`
      : `Sign-in with Microsoft work, school or personal accounts through an app of this Spyria (optional). In Microsoft Entra > App registrations (https://entra.microsoft.com), register an app for Accounts in any organizational directory and personal Microsoft accounts, with the web redirect URI ${origin}/auth/callback, then create a client secret.${canRegisterWithAz ? ' Or answer create to register it now with az.' : ''}`
  if (!asker.isUnattended && existing.clientId === undefined) console.log(guide)
  return asker.ask(
    `${provider}-client-id`,
    `${provider === 'google' ? 'Google' : 'Microsoft'} client id (empty to skip${existing.clientId ? ', - to remove' : ''})`,
    existing.clientId ?? '',
  )
}

export const instanceAppOf = (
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

export const oidcAccountAppOf = (asker: Asker, origin: string, existing: Environment) => {
  const savedIssuer = existing.SPYRIA_OIDC_ISSUER
  if (!asker.isUnattended && savedIssuer === undefined)
    console.log(
      `Sign-in with accounts of another OIDC provider through an app of this Spyria (optional). Register a client there with the redirect URI ${origin}/auth/callback and the scopes openid, email and profile.`,
    )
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
