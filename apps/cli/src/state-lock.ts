import { hostname, userInfo } from 'node:os'
import type { StateBackend } from './cloud-state.ts'
import { say } from './terminal.ts'

type Cloud = 'aws' | 'azure' | 'gcp'
export type LockRunner = {
  isInstalled: (tool: string) => boolean
  succeeds: (command: string[]) => boolean
  read: (command: string[]) => string | undefined
}

export type StateLock = { id: string; who: string; createdAt: Date | undefined }

type LockInfo = { ID?: unknown; Who?: unknown; Created?: unknown }

const lockFrom = (text: string | undefined, id?: string): StateLock | undefined => {
  if (text === undefined) return undefined
  try {
    const info = JSON.parse(text) as LockInfo | null
    if (typeof info !== 'object' || info === null || Array.isArray(info)) return undefined
    const created = typeof info.Created === 'string' ? new Date(info.Created) : undefined
    return {
      id: id ?? (typeof info.ID === 'string' ? info.ID : ''),
      who: typeof info.Who === 'string' ? info.Who : '',
      createdAt: created && !Number.isNaN(created.getTime()) ? created : undefined,
    }
  } catch {
    return undefined
  }
}

const awsLockOf = (backend: StateBackend, runner: LockRunner) => {
  const key = `${backend.key}.tflock`
  const region = ['--region', backend.region ?? '']
  if (!runner.succeeds(['aws', 's3api', 'head-object', '--bucket', backend.bucket ?? '', '--key', key, ...region]))
    return undefined
  return lockFrom(runner.read(['aws', 's3', 'cp', `s3://${backend.bucket}/${key}`, '-', ...region]))
}

const googleLockOf = (backend: StateBackend, runner: LockRunner) => {
  const lockFile = `gs://${backend.bucket}/${backend.prefix}/default.tflock`
  if (!runner.succeeds(['gcloud', 'storage', 'objects', 'describe', lockFile])) return undefined
  const generation = runner.read(['gcloud', 'storage', 'objects', 'describe', lockFile, '--format=value(generation)'])
  return lockFrom(runner.read(['gcloud', 'storage', 'cat', lockFile]), generation)
}

const azureLockOf = (backend: StateBackend, runner: LockRunner) => {
  const blob = [
    ...['--account-name', backend.storage_account_name ?? '', '--container-name', backend.container_name ?? ''],
    ...['--name', backend.key ?? '', '--auth-mode', 'login'],
  ]
  if (runner.read(['az', 'storage', 'blob', 'exists', ...blob, '--query', 'exists', '-o', 'tsv']) !== 'true')
    return undefined
  const shown = runner.read([
    ...['az', 'storage', 'blob', 'show', ...blob],
    ...['--query', '{lease: properties.lease.state, lock: metadata.terraformlockid}', '-o', 'json'],
  ])
  const { lease, lock } = JSON.parse(shown ?? '{}') as { lease?: string; lock?: string }
  if (lease !== 'leased') return undefined
  return (
    lockFrom(lock ? Buffer.from(lock, 'base64').toString() : undefined) ?? { id: '', who: '', createdAt: undefined }
  )
}

export const stateLockOf = (cloud: Cloud, backend: StateBackend, runner: LockRunner) =>
  ({ aws: awsLockOf, azure: azureLockOf, gcp: googleLockOf })[cloud](backend, runner)

const upgradeJobName = 'spyria-upgrade'

const runningUpgradeCountOf = (cloud: Cloud, variables: Record<string, unknown>, runner: LockRunner) => {
  if (cloud === 'aws')
    return runner.read([
      ...['aws', 'ecs', 'list-tasks', '--region', String(variables.region), '--cluster', 'spyria'],
      ...['--family', upgradeJobName, '--desired-status', 'RUNNING', '--query', 'length(taskArns)', '--output', 'text'],
    ])
  if (cloud === 'azure')
    return runner.read([
      ...['az', 'containerapp', 'job', 'execution', 'list', '--name', upgradeJobName, '--resource-group', 'spyria'],
      ...['--subscription', String(variables.subscription_id)],
      ...['--query', "length([?properties.status=='Running' || properties.status=='Processing'])", '-o', 'tsv'],
    ])
  const executions = runner.read([
    ...['gcloud', 'run', 'jobs', 'executions', 'list', '--job', upgradeJobName],
    ...['--region', String(variables.region), '--project', String(variables.project), '--format', 'json'],
  ])
  if (executions === undefined) return undefined
  const listed = JSON.parse(executions) as { status?: { completionTime?: string } }[]
  return String(listed.filter((execution) => !execution.status?.completionTime).length)
}

export const isUpgradeRunning = (cloud: Cloud, variables: Record<string, unknown>, runner: LockRunner) => {
  const count = runningUpgradeCountOf(cloud, variables, runner)
  return count !== undefined && /^\d+$/.test(count) && count !== '0'
}

const isTofuRunningHere = (runner: LockRunner) =>
  !runner.isInstalled('pgrep') || runner.succeeds(['pgrep', '-x', 'tofu'])

export const thisMachine = () => `${userInfo().username}@${hostname()}`

const ageOf = (milliseconds: number) => {
  const minutes = Math.max(0, Math.floor(milliseconds / 60_000))
  if (minutes < 120) return `${minutes} minute${minutes === 1 ? '' : 's'}`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours} hours`
  return `${Math.floor(hours / 24)} days`
}

export const lockDescriptionOf = (lock: StateLock, now: Date) => {
  const owner = lock.who || 'an unknown owner'
  if (!lock.createdAt) return `The OpenTofu state is locked by ${owner}`
  const taken = `${lock.createdAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`
  return `The OpenTofu state is locked by ${owner} since ${taken}, ${ageOf(now.getTime() - lock.createdAt.getTime())} ago`
}

export type LockRelease = {
  cloud: Cloud
  backend: StateBackend
  variables: Record<string, unknown>
  runner: LockRunner
  folder: string
  tofu: string
  retryCommand: string
  confirm: ((question: string) => boolean) | undefined
  forceUnlock: (id: string) => boolean
  machine?: string
  now?: Date
}

export const clearStaleStateLock = ({
  cloud,
  backend,
  variables,
  runner,
  folder,
  tofu,
  retryCommand,
  confirm,
  forceUnlock,
  machine = thisMachine(),
  now = new Date(),
}: LockRelease) => {
  const lock = stateLockOf(cloud, backend, runner)
  if (!lock) return
  say.warn(`${lockDescriptionOf(lock, now)}${lock.id ? ` (lock ${lock.id})` : ''}.`)
  const unlockCommand = `cd ${folder} && ${tofu} force-unlock -force ${lock.id}`
  if (lock.who !== machine) {
    if (isUpgradeRunning(cloud, variables, runner))
      throw new Error(
        `An upgrade started from Workspace settings is running and holds it: wait for it to finish, then run ${retryCommand} again`,
      )
    throw new Error(
      lock.id
        ? `Another machine or the upgrade job holds it: wait for that run to finish, then run ${retryCommand} again. If it stopped without releasing the lock, release it with ${unlockCommand}`
        : `Another machine or the upgrade job holds it: wait for that run to finish, then run ${retryCommand} again`,
    )
  }
  if (isTofuRunningHere(runner))
    throw new Error(
      `It was taken on this machine, where OpenTofu may still run: let it finish, then run ${retryCommand} again. If no OpenTofu runs anymore, release it with ${unlockCommand}`,
    )
  say.note('It was taken on this machine and no OpenTofu runs here: the run that took it stopped without releasing it.')
  if (!confirm?.('Release the lock now'))
    throw new Error(`Release it with ${unlockCommand}, then run ${retryCommand} again`)
  if (!forceUnlock(lock.id)) throw new Error(`Releasing the lock failed: the message above says why`)
  say.success('Released the lock of the OpenTofu state')
}
