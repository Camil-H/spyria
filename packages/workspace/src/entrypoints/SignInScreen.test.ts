import { expect, spyOn, test } from 'bun:test'
import { unexpectedFailureMessage } from '@spyria/ui'
import { outcomeOrFailureOf, refusalOf } from './SignInScreen.tsx'

test('a sign-in that answers keeps its outcome', async () => {
  expect(await outcomeOrFailureOf(async () => ({ status: 'not_invited', email: 'pat@example.com' }))).toEqual({
    status: 'not_invited',
    email: 'pat@example.com',
  })
})

test('a sign-in that fails, such as when the server cannot be reached, is refused with a plain message so it can be tried again', async () => {
  const consoleError = spyOn(console, 'error').mockImplementation(() => {})
  try {
    expect(await outcomeOrFailureOf(() => Promise.reject(new TypeError('Failed to fetch')))).toEqual({
      status: 'refused',
      message: unexpectedFailureMessage,
    })
  } finally {
    consoleError.mockRestore()
  }
})

test('an address nobody invited is told so, and where this Spyria offers no Google or Microsoft sign-in, a guest learns why', () => {
  expect(refusalOf({ status: 'not_invited', email: 'pat@example.com', hasAccountSignIn: true })).toBe(
    'No workspace has invited pat@example.com',
  )
  expect(refusalOf({ status: 'not_invited', email: 'pat@example.com', hasAccountSignIn: false })).toBe(
    'No workspace has invited pat@example.com to sign in here. Guests sign in with Google or Microsoft, which this Spyria does not offer yet: if you were invited as a guest, tell the person who invited you.',
  )
})
