import type { Environment } from './environment.ts'

export type ReleaseFiles = { compose: string; bifrost: string; caddyfile?: string }
export type Release = { environment: Environment; files: ReleaseFiles }

export type UpgradeMachine = {
  writeRelease: (release: Release) => void
  pull: () => void
  stopAllButPostgres: (environment: Environment) => void
  backup: () => Promise<string[]>
  restore: (environment: Environment, backups: readonly string[]) => Promise<void>
  start: (environment: Environment) => Promise<void>
}

type Step = {
  failure: string
  run: () => unknown
  undo?: () => unknown
  afterGoingBack: string
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const stepsOf = (machine: UpgradeMachine, previous: Release, next: Release) => {
  const from = previous.environment.SPYRIA_VERSION
  const to = next.environment.SPYRIA_VERSION
  let backups: string[] = []
  const steps: Step[] = [
    {
      failure: `Writing the release files of Spyria ${to} failed`,
      run: () => machine.writeRelease(next),
      undo: () => machine.writeRelease(previous),
      afterGoingBack: `Spyria ${from} keeps running`,
    },
    {
      failure: `Pulling the images of Spyria ${to} failed`,
      run: () => machine.pull(),
      afterGoingBack: `Spyria ${from} keeps running`,
    },
    {
      failure: 'Stopping Spyria failed',
      run: () => machine.stopAllButPostgres(previous.environment),
      undo: async () => {
        machine.writeRelease(previous)
        await machine.start(previous.environment)
      },
      afterGoingBack: `Spyria ${from} runs again, nothing changed`,
    },
    {
      failure: 'Backing up the databases failed',
      run: async () => {
        backups = await machine.backup()
      },
      afterGoingBack: `Spyria ${from} runs again, nothing changed`,
    },
    {
      failure: `Spyria ${to} did not start`,
      run: () => machine.start(next.environment),
      undo: async () => {
        machine.stopAllButPostgres(next.environment)
        machine.writeRelease(previous)
        await machine.restore(previous.environment, backups)
      },
      afterGoingBack: `Spyria ${from} runs again, with the databases as they were before the upgrade`,
    },
  ]
  return { steps, backupsTaken: () => backups }
}

const goneBackFrom = async (begun: readonly Step[]) => {
  for (const step of begun.toReversed())
    if (step.undo)
      try {
        await step.undo()
      } catch (error) {
        return messageOf(error)
      }
  return undefined
}

export const upgradeWith = async (machine: UpgradeMachine, previous: Release, next: Release) => {
  const { steps, backupsTaken } = stepsOf(machine, previous, next)
  for (const [index, step] of steps.entries())
    try {
      await step.run()
    } catch (error) {
      const failure = `${step.failure} (${messageOf(error)})`
      const undoFailure = await goneBackFrom(steps.slice(0, index + 1))
      if (undoFailure === undefined) throw new Error(`${failure}: ${step.afterGoingBack}`)
      const backups = backupsTaken()
      throw new Error(
        `${failure}, and going back to Spyria ${previous.environment.SPYRIA_VERSION} failed too (${undoFailure})${backups.length > 0 ? `: restore ${backups.join(' and ')} with spyria restore` : ''}`,
      )
    }
}
