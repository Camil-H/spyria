import { expect, test } from 'bun:test'
import { claimCodeOfCreatedHosts, createdHostLimitOf, createdHostSettingsOf } from './created-host-settings.ts'

const instance = {
  deployment: 'spyria',
  hostImage: 'ghcr.io/spyria/spyria-host:1.5.0',
  origin: 'https://spyria.example.com',
  tokenSecret: 'a secret',
}
const machineCloud = JSON.stringify({ cloud: 'aws', region: 'eu-west-3', launchTemplateId: 'lt-1' })

test('a created host gets the same claim code at every attempt, and no other host or install gets it', async () => {
  const claimCodeOf = claimCodeOfCreatedHosts('a secret')
  const host = { workspaceId: 'workspace', hostId: 'host' }
  const code = await claimCodeOf(host)
  expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{16}$/)
  expect(await claimCodeOf(host)).toBe(code)
  expect(await claimCodeOf({ ...host, hostId: 'other host' })).not.toBe(code)
  expect(await claimCodeOf({ ...host, workspaceId: 'other workspace' })).not.toBe(code)
  expect(await claimCodeOfCreatedHosts('another secret')(host)).not.toBe(code)
})

test('an install creates hosts only with a cloud to create them in and a limit above 0, and with 0 still stops and deletes those it created', () => {
  expect(createdHostSettingsOf({}, instance)).toBeUndefined()
  for (const limit of [undefined, '0']) {
    const settings = createdHostSettingsOf(
      { SPYRIA_MACHINE_CLOUD: machineCloud, SPYRIA_CREATED_HOSTS: limit },
      instance,
    )
    expect(settings?.createdHostLimit).toBe(0)
    expect(settings?.machineCloud).toBeDefined()
  }
  expect(
    createdHostSettingsOf({ SPYRIA_MACHINE_CLOUD: machineCloud, SPYRIA_CREATED_HOSTS: '2' }, instance),
  ).toMatchObject({ createdHostLimit: 2, origin: 'https://spyria.example.com' })
})

test('a limit that is not a whole number of 0 or more, or a cloud without a released host image, stops the server', () => {
  for (const limit of ['-1', '1.5', 'many']) expect(() => createdHostLimitOf(limit)).toThrow('SPYRIA_CREATED_HOSTS')
  expect(() =>
    createdHostSettingsOf(
      { SPYRIA_MACHINE_CLOUD: machineCloud, SPYRIA_CREATED_HOSTS: '1' },
      { ...instance, hostImage: undefined },
    ),
  ).toThrow('host image')
})
