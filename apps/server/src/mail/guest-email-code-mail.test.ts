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

test('the code email is a table layout at most 480 pixels wide, light with dark overrides, its logo attached inline rather than fetched', () => {
  const { html, attachments } = guestEmailCodeMailOf({
    to: 'gus@gmail.com',
    code: '01234567',
    hostname: 'spyria.example.com',
    workspaceNames: ['Umbrella'],
    minutes: 10,
  })
  expect(html).toContain('role="presentation"')
  expect(html).toContain('max-width:480px')
  expect(html).toContain('@media (prefers-color-scheme: dark)')
  expect(html).toContain('background-color:#f7f8fb')
  expect(html).toContain('background-color: #0d0d0f !important')
  expect(html).toMatch(/font-family:ui-monospace[^>]*>0123 4567</)
  expect(html).not.toContain('var(--')
  expect([...html.matchAll(/<img src="([^"]+)"/g)].map(([, source]) => source)).toEqual(['cid:spyria-logo'])
  expect(attachments?.map(({ cid, contentType }) => ({ cid, contentType }))).toEqual([
    { cid: 'spyria-logo', contentType: 'image/png' },
  ])
  expect(attachments?.[0]?.content.subarray(1, 4).toString()).toBe('PNG')
})
