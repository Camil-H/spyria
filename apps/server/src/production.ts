import { isTrustedProxySetting } from './rate-limits.ts'

const minimumSecretLength = 32
const minimumTokenSecretLength = 64
const installHostTokenPattern = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{16}$/
const accountOidcSettings = ['SPYRIA_OIDC_ISSUER', 'SPYRIA_OIDC_CLIENT_ID', 'SPYRIA_OIDC_CLIENT_SECRET']
const mailSettings = ['SPYRIA_SMTP_URL', 'SPYRIA_MAIL_FROM']
const smtpProtocols = new Set(['smtp:', 'smtps:'])
const requiredSettings = ['SPYRIA_GATEWAY_URL', 'SPYRIA_GATEWAY_ADMIN_USER', 'SPYRIA_GATEWAY_ADMIN_PASSWORD']
const isDevelopmentDefault = (value: string) => value === 'spyria' || value.startsWith('spyria-dev-')
const originOf = (url: string) => URL.parse(url)?.origin

const secretProblemOf = (name: string, value: string, minimumLength = minimumSecretLength) => {
  if (!value) return `${name} is required.`
  if (value.length < minimumLength) return `${name} must be at least ${minimumLength} characters.`
  if (isDevelopmentDefault(value)) return `${name} must not be a development default.`
}

export const productionProblemsOf = (environment: Record<string, string | undefined>) => {
  const mode = environment.SPYRIA_ENV
  if (!mode) return []
  if (mode !== 'production') return [`SPYRIA_ENV must be unset (development) or production, not ${mode}.`]
  const settingOf = (name: string) => environment[name] ?? ''
  const appOrigin = settingOf('SPYRIA_APP_ORIGIN')
  const problems = [
    settingOf('SPYRIA_AUTH_MODE') !== 'sso' && 'SPYRIA_AUTH_MODE must be sso.',
    secretProblemOf('SPYRIA_TOKEN_SECRET', settingOf('SPYRIA_TOKEN_SECRET'), minimumTokenSecretLength),
    secretProblemOf('SPYRIA_SECRETS_KEY', settingOf('SPYRIA_SECRETS_KEY')),
    secretProblemOf('SPYRIA_SETUP_TOKEN', settingOf('SPYRIA_SETUP_TOKEN')),
    settingOf('SPYRIA_INSTALL_HOST_TOKEN') !== '' &&
      !installHostTokenPattern.test(settingOf('SPYRIA_INSTALL_HOST_TOKEN')) &&
      'SPYRIA_INSTALL_HOST_TOKEN must be 16 characters from ABCDEFGHJKMNPQRSTUVWXYZ23456789.',
    !appOrigin.startsWith('https://') && 'SPYRIA_APP_ORIGIN must start with https://.',
    (!originOf(appOrigin) || originOf(settingOf('SPYRIA_OIDC_REDIRECT_URI')) !== originOf(appOrigin)) &&
      'SPYRIA_OIDC_REDIRECT_URI must be on SPYRIA_APP_ORIGIN.',
    ...requiredSettings.map((name) => !settingOf(name) && `${name} is required.`),
    new Set(accountOidcSettings.map((name) => settingOf(name).trim() === '')).size > 1 &&
      `${accountOidcSettings.join(', ')} are set together or not at all.`,
    new Set(mailSettings.map((name) => settingOf(name).trim() === '')).size > 1 &&
      `${mailSettings.join(' and ')} are set together or not at all.`,
    settingOf('SPYRIA_SMTP_URL').trim() !== '' &&
      !smtpProtocols.has(URL.parse(settingOf('SPYRIA_SMTP_URL'))?.protocol ?? '') &&
      'SPYRIA_SMTP_URL must start with smtp:// or smtps://.',
    !isTrustedProxySetting(environment.SPYRIA_TRUSTED_PROXY) &&
      'SPYRIA_TRUSTED_PROXY must be unset, cloudflare, or x-forwarded-for:1 to 3.',
    ...['SPYRIA_GATEWAY_ADMIN_USER', 'SPYRIA_GATEWAY_ADMIN_PASSWORD'].map(
      (name) => isDevelopmentDefault(settingOf(name)) && `${name} must not be a development default.`,
    ),
  ]
  return problems.filter((problem) => typeof problem === 'string')
}
