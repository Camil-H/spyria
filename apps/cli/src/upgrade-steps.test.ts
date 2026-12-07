import { expect, test } from 'bun:test'
import { type Release, type UpgradeMachine, upgradeWith } from './upgrade-steps.ts'

const previous: Release = {
  environment: { SPYRIA_VERSION: '1.2.0' },
  files: { compose: 'compose 1.2.0', bifrost: 'bifrost 1.2.0' },
}
const next: Release = {
  environment: { SPYRIA_VERSION: '1.3.0' },
  files: { compose: 'compose 1.3.0', bifrost: 'bifrost 1.3.0' },
}
type Action = keyof UpgradeMachine

const machineFailing = (failures: Partial<Record<string, string>> = {}) => {
  const calls: string[] = []
  const act = (action: Action, detail = '') => {
    const call = detail ? `${action} ${detail}` : action
    calls.push(call)
    const failure = failures[call] ?? failures[action]
    if (failure) throw new Error(failure)
  }
  const machine: UpgradeMachine = {
    writeRelease: (release) => act('writeRelease', release.environment.SPYRIA_VERSION),
    pull: () => act('pull'),
    stopAllButPostgres: (environment) => act('stopAllButPostgres', environment.SPYRIA_VERSION),
    backup: async () => {
      act('backup')
      return ['backups/spyria-1.dump', 'backups/bifrost-1.dump']
    },
    restore: async (environment, backups) => act('restore', `${environment.SPYRIA_VERSION} ${backups.join(',')}`),
    start: async (environment) => act('start', environment.SPYRIA_VERSION),
  }
  return { calls, machine }
}
const outcomeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => 'upgraded',
    (error: Error) => error.message,
  )

test('an upgrade writes the new release, pulls it, stops Spyria but Postgres, backs up, then starts the new release', async () => {
  const { calls, machine } = machineFailing()
  expect(await outcomeOf(upgradeWith(machine, previous, next))).toBe('upgraded')
  expect(calls).toEqual(['writeRelease 1.3.0', 'pull', 'stopAllButPostgres 1.2.0', 'backup', 'start 1.3.0'])
})

test.each([
  [
    'writeRelease 1.3.0',
    'Writing the release files of Spyria 1.3.0 failed (disk full): Spyria 1.2.0 keeps running',
    ['writeRelease 1.3.0', 'writeRelease 1.2.0'],
  ],
  [
    'pull',
    'Pulling the images of Spyria 1.3.0 failed (registry down): Spyria 1.2.0 keeps running',
    ['writeRelease 1.3.0', 'pull', 'writeRelease 1.2.0'],
  ],
  [
    'stopAllButPostgres 1.2.0',
    'Stopping Spyria failed (daemon busy): Spyria 1.2.0 runs again, nothing changed',
    [
      'writeRelease 1.3.0',
      'pull',
      'stopAllButPostgres 1.2.0',
      'writeRelease 1.2.0',
      'start 1.2.0',
      'writeRelease 1.2.0',
    ],
  ],
  [
    'backup',
    'Backing up the databases failed (pg_dump failed): Spyria 1.2.0 runs again, nothing changed',
    [
      'writeRelease 1.3.0',
      'pull',
      'stopAllButPostgres 1.2.0',
      'backup',
      'writeRelease 1.2.0',
      'start 1.2.0',
      'writeRelease 1.2.0',
    ],
  ],
  [
    'start 1.3.0',
    'Spyria 1.3.0 did not start (migration failed): Spyria 1.2.0 runs again, with the databases as they were before the upgrade',
    [
      'writeRelease 1.3.0',
      'pull',
      'stopAllButPostgres 1.2.0',
      'backup',
      'start 1.3.0',
      'stopAllButPostgres 1.3.0',
      'writeRelease 1.2.0',
      'restore 1.2.0 backups/spyria-1.dump,backups/bifrost-1.dump',
      'writeRelease 1.2.0',
      'start 1.2.0',
      'writeRelease 1.2.0',
    ],
  ],
])(
  'when %p fails, the steps already taken are undone in reverse and the message says what runs',
  async (failing, message, expectedCalls) => {
    const reasons: Record<string, string> = {
      'writeRelease 1.3.0': 'disk full',
      pull: 'registry down',
      'stopAllButPostgres 1.2.0': 'daemon busy',
      backup: 'pg_dump failed',
      'start 1.3.0': 'migration failed',
    }
    const { calls, machine } = machineFailing({ [failing]: reasons[failing] })
    expect(await outcomeOf(upgradeWith(machine, previous, next))).toBe(message)
    expect(calls).toEqual(expectedCalls)
  },
)

test('when the backup fails and the previous release does not start again, the message says both', async () => {
  const { machine } = machineFailing({ backup: 'pg_dump failed', 'start 1.2.0': 'port taken' })
  expect(await outcomeOf(upgradeWith(machine, previous, next))).toBe(
    'Backing up the databases failed (pg_dump failed), and going back to Spyria 1.2.0 failed too (port taken)',
  )
})

test('when the new release does not start and restoring fails, the message names the backups to restore by hand', async () => {
  const { calls, machine } = machineFailing({ 'start 1.3.0': 'migration failed', restore: 'dropdb failed' })
  expect(await outcomeOf(upgradeWith(machine, previous, next))).toBe(
    'Spyria 1.3.0 did not start (migration failed), and going back to Spyria 1.2.0 failed too (dropdb failed): restore backups/spyria-1.dump and backups/bifrost-1.dump with spyria restore',
  )
  expect(calls).not.toContain('start 1.2.0')
})
