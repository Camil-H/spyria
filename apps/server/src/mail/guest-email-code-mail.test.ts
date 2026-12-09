import { expect, test } from 'bun:test'
import { guestEmailCodeMailOf } from './guest-email-code-mail.ts'

test('the code email names the host and the workspaces, groups the code 4+4 and holds no link', () => {
  const mail = guestEmailCodeMailOf({
    to: 'gus@gmail.com',
    code: '01234567',
    hostname: 'spyria.example.com',
    workspaceNames: ['Umbrella', 'Tyrell <R&D>'],
    minutes: 10,
  })
  expect(mail.to).toBe('gus@gmail.com')
  expect(mail.subject).toBe('Your Spyria sign-in code')
  for (const body of [mail.text, mail.html]) {
    expect(body).toContain('spyria.example.com')
    expect(body).toContain('0123 4567')
    expect(body).toContain('valid 10 minutes')
    expect(body).toContain('If you did not ask for it, ignore this email')
    expect(body).not.toContain('http')
  }
  expect(mail.text).toContain('Umbrella, Tyrell <R&D>')
  expect(mail.html).toContain('Umbrella, Tyrell &lt;R&amp;D&gt;')
  expect(mail.html).not.toContain('href')
})
