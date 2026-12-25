import { expect, test } from 'bun:test'
import { productionProblemsOf } from './production.ts'

const production = {
  SPYRIA_ENV: 'production',
  SPYRIA_AUTH_MODE: 'sso',
  SPYRIA_TOKEN_SECRET: 'a'.repeat(64),
  SPYRIA_SECRETS_KEY: 'b'.repeat(64),
  SPYRIA_SETUP_TOKEN: 'd'.repeat(48),
  SPYRIA_APP_ORIGIN: 'https://spyria.example',
  SPYRIA_OIDC_REDIRECT_URI: 'https://spyria.example/auth/callback',
  SPYRIA_GATEWAY_URL: 'http://gateway:8080',
  SPYRIA_GATEWAY_ADMIN_USER: 'gateway-admin',
  SPYRIA_GATEWAY_ADMIN_PASSWORD: 'c'.repeat(40),
}
const problemsWith = (changes: Record<string, string | undefined>) =>
  productionProblemsOf({ ...production, ...changes })

test('a correct production environment and development pass', () => {
  expect(productionProblemsOf(production)).toEqual([])
  expect(productionProblemsOf({ ...production, SPYRIA_ENV: undefined, SPYRIA_AUTH_MODE: 'dex' })).toEqual([])
  expect(productionProblemsOf({})).toEqual([])
})

test('SPYRIA_ENV is unset or production', () => {
  expect(problemsWith({ SPYRIA_ENV: 'staging' })).toEqual([
    'SPYRIA_ENV must be unset (development) or production, not staging.',
  ])
})

test('the auth mode is sso', () => {
  expect(problemsWith({ SPYRIA_AUTH_MODE: 'dex' })).toEqual(['SPYRIA_AUTH_MODE must be sso.'])
  expect(problemsWith({ SPYRIA_AUTH_MODE: undefined })).toEqual(['SPYRIA_AUTH_MODE must be sso.'])
})

test.each([
  ['SPYRIA_TOKEN_SECRET', 64],
  ['SPYRIA_SECRETS_KEY', 32],
  ['SPYRIA_SETUP_TOKEN', 32],
])('%s is present, at least %d characters and not a dev default', (name, minimumLength) => {
  expect(problemsWith({ [name]: undefined })).toEqual([`${name} is required.`])
  expect(problemsWith({ [name]: 'x'.repeat(minimumLength - 1) })).toEqual([
    `${name} must be at least ${minimumLength} characters.`,
  ])
  expect(problemsWith({ [name]: `spyria-dev-${'x'.repeat(minimumLength)}` })).toEqual([
    `${name} must not be a development default.`,
  ])
})

test('the app origin is https and the OIDC redirect is on it', () => {
  expect(
    problemsWith({ SPYRIA_APP_ORIGIN: 'http://spyria.example', SPYRIA_OIDC_REDIRECT_URI: 'http://spyria.example/cb' }),
  ).toEqual(['SPYRIA_APP_ORIGIN must start with https://.'])
  expect(problemsWith({ SPYRIA_OIDC_REDIRECT_URI: 'https://other.example/auth/callback' })).toEqual([
    'SPYRIA_OIDC_REDIRECT_URI must be on SPYRIA_APP_ORIGIN.',
  ])
  expect(problemsWith({ SPYRIA_OIDC_REDIRECT_URI: undefined })).toEqual([
    'SPYRIA_OIDC_REDIRECT_URI must be on SPYRIA_APP_ORIGIN.',
  ])
})

test('an OIDC app for accounts takes its issuer, client id and secret together', () => {
  const together =
    'SPYRIA_OIDC_ISSUER, SPYRIA_OIDC_CLIENT_ID, SPYRIA_OIDC_CLIENT_SECRET are set together or not at all.'
  const app = {
    SPYRIA_OIDC_ISSUER: 'https://idp.example',
    SPYRIA_OIDC_CLIENT_ID: 'app',
    SPYRIA_OIDC_CLIENT_SECRET: 'secret',
  }
  expect(problemsWith(app)).toEqual([])
  expect(problemsWith({ ...app, SPYRIA_OIDC_CLIENT_SECRET: undefined })).toEqual([together])
  expect(problemsWith({ SPYRIA_OIDC_ISSUER: 'https://idp.example' })).toEqual([together])
  expect(problemsWith({ ...app, SPYRIA_OIDC_CLIENT_ID: '  ' })).toEqual([together])
})

test('email sending takes an smtp or smtps URL and a from address together', () => {
  const together = 'SPYRIA_SMTP_URL and SPYRIA_MAIL_FROM are set together or not at all.'
  const mail = {
    SPYRIA_SMTP_URL: 'smtps://resend:secret@smtp.resend.com:465',
    SPYRIA_MAIL_FROM: 'Spyria <no-reply@spyria.example>',
  }
  expect(problemsWith(mail)).toEqual([])
  expect(problemsWith({ ...mail, SPYRIA_SMTP_URL: 'smtp://user:secret@smtp.example:587' })).toEqual([])
  expect(problemsWith({ ...mail, SPYRIA_MAIL_FROM: undefined })).toEqual([together])
  expect(problemsWith({ ...mail, SPYRIA_SMTP_URL: ' ' })).toEqual([together])
  expect(problemsWith({ ...mail, SPYRIA_SMTP_URL: 'https://user:secret@smtp.example' })).toEqual([
    'SPYRIA_SMTP_URL must start with smtp:// or smtps://.',
  ])
})

test('SPYRIA_GATEWAY_URL is required', () => {
  expect(problemsWith({ SPYRIA_GATEWAY_URL: '' })).toEqual(['SPYRIA_GATEWAY_URL is required.'])
})

test('the gateway admin login is present and not the dev default', () => {
  expect(problemsWith({ SPYRIA_GATEWAY_ADMIN_USER: undefined, SPYRIA_GATEWAY_ADMIN_PASSWORD: undefined })).toEqual([
    'SPYRIA_GATEWAY_ADMIN_USER is required.',
    'SPYRIA_GATEWAY_ADMIN_PASSWORD is required.',
  ])
  expect(
    problemsWith({ SPYRIA_GATEWAY_ADMIN_USER: 'spyria', SPYRIA_GATEWAY_ADMIN_PASSWORD: 'spyria-dev-gateway' }),
  ).toEqual([
    'SPYRIA_GATEWAY_ADMIN_USER must not be a development default.',
    'SPYRIA_GATEWAY_ADMIN_PASSWORD must not be a development default.',
  ])
})

test('every problem is listed at once', () => {
  expect(productionProblemsOf({ SPYRIA_ENV: 'production' })).toHaveLength(9)
})

test('a trusted proxy is unset or cloudflare', () => {
  expect(problemsWith({ SPYRIA_TRUSTED_PROXY: 'cloudflare' })).toEqual([])
  expect(problemsWith({ SPYRIA_TRUSTED_PROXY: 'x-forwarded-for:2' })).toEqual([])
  for (const refused of ['nginx', 'x-forwarded-for:0', 'x-forwarded-for'])
    expect(problemsWith({ SPYRIA_TRUSTED_PROXY: refused })).toEqual([
      'SPYRIA_TRUSTED_PROXY must be unset, cloudflare, or x-forwarded-for:1 to 3.',
    ])
})

test('an install code, when set, is 16 characters of the claim code alphabet', () => {
  expect(problemsWith({ SPYRIA_INSTALL_HOST_TOKEN: 'ABCDEFGHJKMNPQRS' })).toEqual([])
  for (const refused of ['ABC', 'abcdefghjkmnpqrs', 'ABCDEFGHJKMNPQR0'])
    expect(problemsWith({ SPYRIA_INSTALL_HOST_TOKEN: refused })).toEqual([
      'SPYRIA_INSTALL_HOST_TOKEN must be 16 characters from ABCDEFGHJKMNPQRSTUVWXYZ23456789.',
    ])
})
