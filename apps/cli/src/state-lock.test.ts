import './testing/plain-output.ts'
import { expect, test } from 'bun:test'
import type { LockRunner } from './state-lock.ts'
import { clearStaleStateLock, type LockRelease, lockDescriptionOf, stateLockOf } from './state-lock.ts'

const machine = 'ops@laptop.local'
const lockInfoOf = (who: string, id = '1df3041a-0000-4000-8000-000000000000') =>
  JSON.stringify({
    ID: id,
    Operation: 'OperationTypeApply',
    Info: '',
    Who: who,
    Version: '1.10.6',
    Created: '2026-12-11T21:45:12.345Z',
    Path: 'spyria-state-123-eu-west-1/qa.example.com/terraform.tfstate',
  })

const awsBackend = {
  bucket: 'spyria-state-123-eu-west-1',
  key: 'qa.example.com/terraform.tfstate',
  region: 'eu-west-1',
}
const awsLockFile = 's3://spyria-state-123-eu-west-1/qa.example.com/terraform.tfstate.tflock'

const runnerOf = ({
  answers = {},
  succeeding = [],
  installed = ['pgrep'],
}: {
  answers?: Record<string, string>
  succeeding?: string[]
  installed?: string[]
}) => {
  const ran: string[] = []
  const runner: LockRunner = {
    isInstalled: (tool) => installed.includes(tool),
    succeeds: (command) => {
      const line = command.join(' ')
      ran.push(line)
      return succeeding.some((start) => line.startsWith(start))
    },
    read: (command) => {
      const line = command.join(' ')
      ran.push(line)
      return Object.entries(answers).find(([start]) => line.startsWith(start))?.[1]
    },
  }
  return { runner, ran }
}

const awsLockedBy = (who: string, more: Record<string, string> = {}, succeeding: string[] = []) =>
  runnerOf({
    answers: { [`aws s3 cp ${awsLockFile} -`]: lockInfoOf(who), ...more },
    succeeding: ['aws s3api head-object', ...succeeding],
  })

const releaseOf = (runner: LockRunner, overrides: Partial<LockRelease> = {}) => {
  const unlocked: string[] = []
  const release: LockRelease = {
    cloud: 'aws',
    backend: awsBackend,
    variables: { region: 'eu-west-1' },
    runner,
    folder: '/home/ops/spyria-aws',
    tofu: '/home/ops/.spyria/tools/tofu-1.10.6/tofu',
    retryCommand: 'spyria setup --cloud aws',
    confirm: () => true,
    forceUnlock: (id) => unlocked.push(id) > 0,
    machine,
    now: new Date('2026-12-22T09:45:00Z'),
    ...overrides,
  }
  return { release, unlocked }
}

const failureOf = (work: () => void) => {
  try {
    work()
  } catch (error) {
    return (error as Error).message
  }
  throw new Error('it did not fail')
}

const unlockCommand =
  'cd /home/ops/spyria-aws && /home/ops/.spyria/tools/tofu-1.10.6/tofu force-unlock -force 1df3041a-0000-4000-8000-000000000000'

test('an unlocked state is left alone, without asking or releasing anything', () => {
  const { runner } = runnerOf({})
  const questions: string[] = []
  const { release, unlocked } = releaseOf(runner, { confirm: (question) => questions.push(question) > 0 })
  clearStaleStateLock(release)
  expect(questions).toEqual([])
  expect(unlocked).toEqual([])
})

test('a lock reads its owner and age from each cloud, with the id force-unlock takes', () => {
  const now = new Date('2026-12-22T09:45:00Z')
  const aws = stateLockOf('aws', awsBackend, awsLockedBy(machine).runner)
  expect(aws?.id).toBe('1df3041a-0000-4000-8000-000000000000')
  expect(lockDescriptionOf(aws ?? { id: '', who: '', createdAt: undefined }, now)).toBe(
    'The OpenTofu state is locked by ops@laptop.local since 2026-12-11 21:45 UTC, 10 days ago',
  )

  const googleLockFile = 'gs://acme-spyria-state/qa.example.com/default.tflock'
  const google = runnerOf({
    answers: {
      [`gcloud storage objects describe ${googleLockFile} --format=value(generation)`]: '1765489512345678',
      [`gcloud storage cat ${googleLockFile}`]: lockInfoOf(machine),
    },
    succeeding: [`gcloud storage objects describe ${googleLockFile}`],
  })
  const googleLock = stateLockOf('gcp', { bucket: 'acme-spyria-state', prefix: 'qa.example.com' }, google.runner)
  expect(googleLock?.id).toBe('1765489512345678')
  expect(googleLock?.who).toBe(machine)

  const azureBackend = {
    storage_account_name: 'spyriastate0123456789ab',
    container_name: 'tofu-state',
    key: 'qa.example.com.tfstate',
  }
  const azureLocked = (lease: string, lock?: string) =>
    runnerOf({
      answers: {
        'az storage blob exists': 'true',
        'az storage blob show': JSON.stringify({ lease, lock }),
      },
    }).runner
  const azureLock = stateLockOf(
    'azure',
    azureBackend,
    azureLocked('leased', Buffer.from(lockInfoOf(machine)).toString('base64')),
  )
  expect(azureLock?.id).toBe('1df3041a-0000-4000-8000-000000000000')
  expect(azureLock?.who).toBe(machine)
  expect(stateLockOf('azure', azureBackend, azureLocked('available'))).toBeUndefined()
  expect(stateLockOf('azure', azureBackend, azureLocked('leased'))).toEqual({ id: '', who: '', createdAt: undefined })
  expect(stateLockOf('azure', azureBackend, runnerOf({ answers: { 'az storage blob exists': 'false' } }).runner)).toBe(
    undefined,
  )
})

test('a lock this machine left behind, with no OpenTofu running here, is released once the operator agrees', () => {
  const { runner, ran } = awsLockedBy(machine)
  const questions: string[] = []
  const { release, unlocked } = releaseOf(runner, { confirm: (question) => questions.push(question) > 0 })
  clearStaleStateLock(release)
  expect(ran).toContain('pgrep -x tofu')
  expect(questions).toEqual(['Release the lock now'])
  expect(unlocked).toEqual(['1df3041a-0000-4000-8000-000000000000'])
})

test('a lock this machine left behind is kept when the operator declines or runs unattended, and setup prints the exact command', () => {
  for (const confirm of [() => false, undefined]) {
    const { release, unlocked } = releaseOf(awsLockedBy(machine).runner, { confirm })
    expect(failureOf(() => clearStaleStateLock(release))).toBe(
      `Release it with ${unlockCommand}, then run spyria setup --cloud aws again`,
    )
    expect(unlocked).toEqual([])
  }
})

test('a lock taken on this machine is never released while OpenTofu runs here, or when that cannot be told', () => {
  const running = releaseOf(awsLockedBy(machine, {}, ['pgrep -x tofu']).runner)
  expect(failureOf(() => clearStaleStateLock(running.release))).toBe(
    `It was taken on this machine, where OpenTofu may still run: let it finish, then run spyria setup --cloud aws again. If no OpenTofu runs anymore, release it with ${unlockCommand}`,
  )
  expect(running.unlocked).toEqual([])
  const withoutPgrep = runnerOf({
    answers: { [`aws s3 cp ${awsLockFile} -`]: lockInfoOf(machine) },
    succeeding: ['aws s3api head-object'],
    installed: [],
  })
  const unknown = releaseOf(withoutPgrep.runner)
  expect(failureOf(() => clearStaleStateLock(unknown.release))).toStartWith('It was taken on this machine')
  expect(unknown.unlocked).toEqual([])
})

test('a lock held by the running upgrade job is never released from here, and no unlock command is offered', () => {
  const upgradeTasks = 'aws ecs list-tasks --region eu-west-1 --cluster spyria --family spyria-upgrade'
  const { release, unlocked } = releaseOf(awsLockedBy('root@ip-10-0-1-23.ec2.internal', { [upgradeTasks]: '1' }).runner)
  const message = failureOf(() => clearStaleStateLock(release))
  expect(message).toBe(
    'An upgrade started from Workspace settings is running and holds it: wait for it to finish, then run spyria setup --cloud aws again',
  )
  expect(message).not.toContain('force-unlock')
  expect(unlocked).toEqual([])
})

test('a lock whose owner looks like this machine is never released while the upgrade job runs', () => {
  const upgradeTasks = 'aws ecs list-tasks --region eu-west-1 --cluster spyria --family spyria-upgrade'
  const questions: string[] = []
  const { release, unlocked } = releaseOf(awsLockedBy(machine, { [upgradeTasks]: '1' }).runner, {
    confirm: (question) => questions.push(question) > 0,
  })
  expect(failureOf(() => clearStaleStateLock(release))).toStartWith('An upgrade started from Workspace settings')
  expect(questions).toEqual([])
  expect(unlocked).toEqual([])
})

test('a lock from another machine is never released from here; setup names it and the command for when that run stopped', () => {
  const upgradeTasks = 'aws ecs list-tasks --region eu-west-1 --cluster spyria --family spyria-upgrade'
  const { release, unlocked } = releaseOf(awsLockedBy('alex@build-box', { [upgradeTasks]: '0' }).runner)
  expect(failureOf(() => clearStaleStateLock(release))).toBe(
    `Another machine or the upgrade job holds it: wait for that run to finish, then run spyria setup --cloud aws again. If it stopped without releasing the lock, release it with ${unlockCommand}`,
  )
  expect(unlocked).toEqual([])
})

test('the upgrade job is looked up on Google Cloud and Azure too', () => {
  const googleLockFile = 'gs://acme-spyria-state/qa.example.com/default.tflock'
  const google = runnerOf({
    answers: {
      [`gcloud storage objects describe ${googleLockFile} --format=value(generation)`]: '17',
      [`gcloud storage cat ${googleLockFile}`]: lockInfoOf('root@localhost'),
      'gcloud run jobs executions list --job spyria-upgrade --region europe-west1 --project acme': JSON.stringify([
        { status: { completionTime: '2026-12-20T10:00:00Z' } },
        { status: { startTime: '2026-12-22T09:40:00Z' } },
      ]),
    },
    succeeding: [`gcloud storage objects describe ${googleLockFile}`],
  })
  const googleRelease = releaseOf(google.runner, {
    cloud: 'gcp',
    backend: { bucket: 'acme-spyria-state', prefix: 'qa.example.com' },
    variables: { project: 'acme', region: 'europe-west1' },
  })
  expect(failureOf(() => clearStaleStateLock(googleRelease.release))).toStartWith('An upgrade started from Workspace')

  const azure = runnerOf({
    answers: {
      'az storage blob exists': 'true',
      'az storage blob show': JSON.stringify({
        lease: 'leased',
        lock: Buffer.from(lockInfoOf('root@upgrade')).toString('base64'),
      }),
      'az containerapp job execution list --name spyria-upgrade --resource-group spyria --subscription sub-1': '1',
    },
  })
  const azureRelease = releaseOf(azure.runner, {
    cloud: 'azure',
    backend: { storage_account_name: 'spyriastate0123456789ab', container_name: 'tofu-state', key: 'qa.tfstate' },
    variables: { subscription_id: 'sub-1' },
  })
  expect(failureOf(() => clearStaleStateLock(azureRelease.release))).toStartWith('An upgrade started from Workspace')
})
