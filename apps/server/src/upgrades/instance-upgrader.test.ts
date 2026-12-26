import { expect, test } from 'bun:test'
import { instanceUpgraderOf } from './instance-upgrader.ts'

const cloudJob = JSON.stringify({ cloud: 'gcp', project: 'p', region: 'r', job: 'j' })
const updater = { SPYRIA_UPDATER_URL: 'http://updater:8080', SPYRIA_UPDATER_TOKEN: 'u'.repeat(64) }

test('an instance serving one organization upgrades from the app, through its cloud job or its updater', () => {
  expect(instanceUpgraderOf({ SPYRIA_UPGRADE_JOB: cloudJob }, { servesOneOrganization: true })?.kind).toBe('cloud')
  expect(instanceUpgraderOf(updater, { servesOneOrganization: true })?.kind).toBe('compose')
  expect(instanceUpgraderOf({}, { servesOneOrganization: true })).toBeUndefined()
})

test('an instance serving several organizations never upgrades from the app, so no workspace admin can upgrade it for the others', () => {
  expect(instanceUpgraderOf({ SPYRIA_UPGRADE_JOB: cloudJob }, { servesOneOrganization: false })).toBeUndefined()
  expect(instanceUpgraderOf(updater, { servesOneOrganization: false })).toBeUndefined()
})
