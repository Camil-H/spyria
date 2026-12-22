import { afterAll, expect, test } from 'bun:test'
import { startFakeSmtp } from '../testing/fake-smtp.ts'
import { createSmtpMailer, MailNotSent } from './mailer.ts'

const credentials = { user: 'spyria', password: 'smtp-password-never-shown' }
const smtp = startFakeSmtp(credentials)
afterAll(() => smtp.stop())

const from = 'Spyria <no-reply@spyria.example>'
const mail = {
  to: 'guest@outside.example',
  subject: 'Your sign-in code',
  text: 'Your code is 1234 5678. Ignore this email if you did not ask for it.',
  html: '<p style="font-family: monospace">Your code is <strong>1234 5678</strong> — é</p>',
}

test('the mailer delivers a text and html email from the configured sender', async () => {
  const mailer = createSmtpMailer({
    smtpUrl: `smtp://${credentials.user}:${credentials.password}@127.0.0.1:${smtp.port}`,
    from,
  })
  await mailer.send(mail)
  expect(smtp.mails).toEqual([{ from, to: mail.to, subject: mail.subject, text: mail.text, html: mail.html }])
})

test('a refused login or an unreachable server rejects without the SMTP password', async () => {
  const refused = createSmtpMailer({
    smtpUrl: `smtp://${credentials.user}:wrong-${credentials.password}@127.0.0.1:${smtp.port}`,
    from,
  })
  const closedPort = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: () => {} } })
  closedPort.stop(true)
  const unreachable = createSmtpMailer({
    smtpUrl: `smtps://${credentials.user}:${credentials.password}@127.0.0.1:${closedPort.port}`,
    from,
  })
  for (const mailer of [refused, unreachable]) {
    const sending = mailer.send(mail)
    await expect(sending).rejects.toBeInstanceOf(MailNotSent)
    const error = await sending.catch((failure: unknown) => failure)
    expect(JSON.stringify({ error, message: String(error), stack: (error as Error).stack })).not.toContain(
      credentials.password,
    )
  }
})
