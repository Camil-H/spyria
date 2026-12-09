import { type askerOf, secretVariables } from './flags.ts'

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
