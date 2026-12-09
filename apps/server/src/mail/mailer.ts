import { DomainError, errorKind, withRetries } from '@spyria/kernel'
import { createTransport } from 'nodemailer'

type InlineImage = { cid: string; filename: string; contentType: string; content: Buffer }
export type Mail = { to: string; subject: string; text: string; html: string; attachments?: InlineImage[] }
export type Mailer = { send: (mail: Mail) => Promise<void> }

const connectionTimeoutMilliseconds = 10_000
const sendTimeoutMilliseconds = 30_000

class MailError extends DomainError {}

export const MailNotSent = errorKind(
  'mail_not_sent',
  (smtpErrorCode: string) => `The SMTP server did not take the email (${smtpErrorCode})`,
  MailError,
)

const failedBeforeConnecting = (error: unknown) => {
  const { syscall, code } = (error ?? {}) as { syscall?: string; code?: string }
  return syscall === 'connect' || code === 'EDNS'
}

const smtpErrorCodeOf = (error: unknown) => {
  const { code } = (error ?? {}) as { code?: unknown }
  return typeof code === 'string' && /^[A-Z_]+$/.test(code) ? code : 'unknown'
}

export const createSmtpMailer = ({ smtpUrl, from }: { smtpUrl: string; from: string }): Mailer => {
  const transport = createTransport({
    url: smtpUrl,
    connectionTimeout: connectionTimeoutMilliseconds,
    greetingTimeout: connectionTimeoutMilliseconds,
    socketTimeout: sendTimeoutMilliseconds,
  })
  return {
    send: async (mail) => {
      await withRetries(() => transport.sendMail({ from, ...mail }), {
        timeoutMilliseconds: sendTimeoutMilliseconds,
        isRetried: (outcome) => 'error' in outcome && failedBeforeConnecting(outcome.error),
      }).catch((error: unknown) => {
        throw new MailNotSent(smtpErrorCodeOf(error))
      })
    },
  }
}
