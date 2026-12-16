import { expect, test } from 'bun:test'
import { organizationsOf, tooManyWorkspacesFor } from './organizations.ts'

test('an instance serves the organizations its setting names, and several when nothing is set', () => {
  expect(organizationsOf('one')).toBe('one')
  expect(organizationsOf(' several ')).toBe('several')
  expect(organizationsOf(undefined)).toBe('several')
  expect(organizationsOf('')).toBe('several')
  expect(() => organizationsOf('two')).toThrow('SPYRIA_ORGANIZATIONS must be one or several, not two')
})

test('one organization refuses an instance holding more than one workspace, and several refuses none', () => {
  expect(tooManyWorkspacesFor('one', 0)).toBeUndefined()
  expect(tooManyWorkspacesFor('one', 1)).toBeUndefined()
  expect(tooManyWorkspacesFor('one', 2)).toBe(
    'This Spyria holds 2 workspaces, so it serves several organizations: set SPYRIA_ORGANIZATIONS=several, or organizations = "several" with OpenTofu',
  )
  expect(tooManyWorkspacesFor('several', 5)).toBeUndefined()
})
