import type { StripeBilling } from './environment.ts'
import { type askerOf, secretVariables } from './flags.ts'
import { say } from './terminal.ts'

export type Asker = ReturnType<typeof askerOf> & { isUnattended: boolean }

export const removal = '-'

export const mailGuide =
  "Email from this Spyria (optional): it emails a sign-in code to external guests. Any SMTP service works: Resend, Amazon SES, SendGrid or your organization's own."
export const mailFromQuestion = "From address of Spyria's emails, for example Spyria <no-reply@example.com>"

const smtpProtocols = ['smtp:', 'smtps:']

export const smtpUrlOf = (asker: ReturnType<typeof askerOf>, savedUrl: string) => {
  const smtpUrl = asker.secret(
    'smtp-url',
    `SMTP URL with its login, smtps://user:password@host:465${savedUrl ? ' (empty keeps the saved one)' : ''}`,
    savedUrl,
  )
  if (smtpUrl === '') throw new Error(`${secretVariables['smtp-url']} is required with a from address`)
  if (!smtpProtocols.includes(URL.parse(smtpUrl)?.protocol ?? ''))
    throw new Error('The SMTP URL must start with smtp:// or smtps://')
  return smtpUrl
}

const organizationChoices = ['one', 'several'] as const
export type Organizations = (typeof organizationChoices)[number]

export const organizationsGuide =
  'One organization: this Spyria holds a single workspace, the one its setup link creates. Several: each organization gets its own workspace, with its own sign-in provider and domains, from a link you print with spyria workspace-link.'

export const organizationsOf = (asker: Asker, saved: string | undefined, isFirstSetup: boolean): Organizations => {
  if (!asker.isUnattended && saved === undefined) {
    say.blank()
    say.note(organizationsGuide)
  }
  const kept = organizationChoices.find((choice) => choice === saved)
  return asker.choose(
    'organizations',
    'Organizations this Spyria serves',
    organizationChoices,
    kept ?? (isFirstSetup ? 'one' : 'several'),
  )
}

const billingChoices = ['off', 'stripe'] as const
const stripeSecretKeyPattern = /^(sk|rk)_(live|test)_\w+$/
const stripeWebhookSecretPattern = /^whsec_\w+$/
const hourCountPattern = /^\d+(\.\d+)?$/
const dayCountPattern = /^\d+$/

const billingGuide =
  'Billing (optional): off gives every workspace every feature with no limit. stripe sells the Starter and Team plans to the organizations this Spyria serves, through your Stripe account.'

const stripeGuideOf = (origin: string) =>
  `In Stripe, create the monthly and yearly prices of Team and a monthly metered price for an hour of each runtime size (small, medium and large), each on a meter that sums seconds, all with a lookup key. Setup then asks how many hours of each size a Team workspace includes each month, and how many days of them the Team trial includes. Also create a webhook endpoint at ${origin}/api/billing/webhook that sends the checkout, subscription and invoice events. Give setup the secret key of the account and the signing secret of that endpoint.`

const savedSecretQuestionOf = (question: string, saved: string) =>
  saved ? `${question} (empty keeps the saved one)` : question

const stripeSecretOf = (
  asker: Asker,
  name: string,
  { question, saved, pattern, expected }: { question: string; saved: string; pattern: RegExp; expected: string },
) => {
  const answer = asker.secret(name, savedSecretQuestionOf(question, saved), saved)
  if (answer === '') throw new Error(`${secretVariables[name]} is required with billing through Stripe`)
  if (!pattern.test(answer)) throw new Error(`${secretVariables[name]} is not ${expected}`)
  return answer
}

const includedHoursOf = (asker: Asker, name: string, question: string, saved: string) => {
  const answer = asker.require(name, question, saved)
  if (!hourCountPattern.test(answer)) throw new Error(`--${name} must be a number of hours from 0, such as 40 or 7.5`)
  return answer
}

const trialDaysOf = (asker: Asker, saved: string) => {
  const answer = asker.ask(
    'runtime-trial-days',
    'Days of those monthly hours the Team trial includes (empty for 7)',
    saved,
  )
  if (answer !== '' && !dayCountPattern.test(answer))
    throw new Error('--runtime-trial-days must be a whole number of days from 0, such as 7')
  return answer
}

export const stripeBillingOf = (
  asker: Asker,
  {
    origin,
    organizations,
    savedBilling,
    saved,
  }: { origin: string; organizations: Organizations; savedBilling: string | undefined; saved: Partial<StripeBilling> },
): StripeBilling | undefined => {
  const kept = billingChoices.find((choice) => choice === savedBilling) ?? 'off'
  if (organizations === 'several' && !asker.isUnattended && savedBilling === undefined) {
    say.blank()
    say.note(billingGuide)
  }
  const billing =
    organizations === 'several' || asker.given('billing')
      ? asker.choose('billing', 'Billing of the workspace plans', billingChoices, kept)
      : kept
  if (billing === 'off') return undefined
  if (organizations === 'one')
    throw new Error(
      'Billing through Stripe sells a plan to each organization, so it needs a Spyria serving several: pass --organizations several, or --billing off',
    )
  if (!asker.isUnattended && !saved.secretKey) {
    say.blank()
    say.note(stripeGuideOf(origin))
  }
  return {
    secretKey: stripeSecretOf(asker, 'stripe-secret-key', {
      question: 'Stripe secret key',
      saved: saved.secretKey ?? '',
      pattern: stripeSecretKeyPattern,
      expected: 'a Stripe secret key, which starts with sk_ or rk_',
    }),
    webhookSecret: stripeSecretOf(asker, 'stripe-webhook-secret', {
      question: 'Signing secret of the Stripe webhook endpoint',
      saved: saved.webhookSecret ?? '',
      pattern: stripeWebhookSecretPattern,
      expected: 'the signing secret of a Stripe webhook endpoint, which starts with whsec_',
    }),
    teamMonthlyLookupKey: asker.require(
      'stripe-team-monthly-lookup-key',
      'Lookup key of the monthly Team price in Stripe',
      saved.teamMonthlyLookupKey ?? '',
    ),
    teamYearlyLookupKey: asker.require(
      'stripe-team-yearly-lookup-key',
      'Lookup key of the yearly Team price in Stripe',
      saved.teamYearlyLookupKey ?? '',
    ),
    runtimeSmallLookupKey: asker.require(
      'stripe-runtime-small-lookup-key',
      'Lookup key of the metered price of an hour of a small runtime in Stripe',
      saved.runtimeSmallLookupKey ?? '',
    ),
    runtimeMediumLookupKey: asker.require(
      'stripe-runtime-medium-lookup-key',
      'Lookup key of the metered price of an hour of a medium runtime in Stripe',
      saved.runtimeMediumLookupKey ?? '',
    ),
    runtimeLargeLookupKey: asker.require(
      'stripe-runtime-large-lookup-key',
      'Lookup key of the metered price of an hour of a large runtime in Stripe',
      saved.runtimeLargeLookupKey ?? '',
    ),
    runtimeHoursSmall: includedHoursOf(
      asker,
      'runtime-hours-small',
      'Hours of a small runtime a Team workspace includes each month',
      saved.runtimeHoursSmall ?? '',
    ),
    runtimeHoursMedium: includedHoursOf(
      asker,
      'runtime-hours-medium',
      'Hours of a medium runtime a Team workspace includes each month',
      saved.runtimeHoursMedium ?? '',
    ),
    runtimeHoursLarge: includedHoursOf(
      asker,
      'runtime-hours-large',
      'Hours of a large runtime a Team workspace includes each month',
      saved.runtimeHoursLarge ?? '',
    ),
    runtimeTrialDays: trialDaysOf(asker, saved.runtimeTrialDays ?? ''),
  }
}
