import { afterEach, expect, test } from 'bun:test'
import { type LogEvent, setLogOutput } from '@spyria/kernel'
import { warnWhenFreeSignUpCannotWork } from './free-sign-up.ts'

afterEach(() => setLogOutput(undefined))

const warningsOf = (settings: Parameters<typeof warnWhenFreeSignUpCannotWork>[0]) => {
  const events: LogEvent[] = []
  setLogOutput((_, logEvent) => events.push(logEvent))
  warnWhenFreeSignUpCannotWork(settings)
  return events.map(({ event }) => event)
}

const googleApp = { google: { clientId: 'google-client', clientSecret: 'google-secret' } }
const billedSeveral = { billing: 'stripe', organizations: 'several', authMode: 'sso' } as const

test('a billed instance with no account sign-in warns at startup that nobody can create a free workspace', () => {
  expect(warningsOf({ ...billedSeveral, instanceApps: {} })).toEqual(['workspace.free_sign_up_unavailable'])
})

test('no warning once an account sign-in is configured, or when the instance offers no free workspace', () => {
  expect(warningsOf({ ...billedSeveral, instanceApps: googleApp })).toEqual([])
  expect(warningsOf({ ...billedSeveral, billing: 'off', instanceApps: {} })).toEqual([])
  expect(warningsOf({ ...billedSeveral, organizations: 'one', instanceApps: {} })).toEqual([])
})
