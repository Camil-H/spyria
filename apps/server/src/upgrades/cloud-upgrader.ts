import { signedHeadersOf } from '../cloud/aws-signature.ts'
import {
  answeredBy,
  awsCredentialsOf,
  azureAuthorizationOf,
  CloudIdentityMissing,
  CloudRefused,
  type Environment,
  type Fetch,
  gcpAuthorizationOf,
} from '../cloud/identity.ts'
import { UpgradeNotStarted, UpgradeRefused, UpgraderUnreachable } from './errors.ts'
import type { Upgrader, UpgradeStatus } from './upgrader.ts'

export type UpgradeJob =
  | { cloud: 'aws'; region: string; cluster: string; taskDefinition: string; eventBus: string }
  | {
      cloud: 'azure'
      subscription: string
      resourceGroup: string
      job: string
      workflow: string
      trigger: string
      clientId: string
    }
  | { cloud: 'gcp'; project: string; region: string; job: string }

type Execution = { state: UpgradeStatus['state']; startedAt: string }
type CloudJob = { start: () => Promise<void>; latest: () => Promise<Execution | undefined> }
type Release = { version: string; publishedAt: string }

const upgradeRequest = { source: 'spyria.server', detailType: 'Upgrade requested' }

const failedMessageOf: Record<UpgradeJob['cloud'], string> = {
  aws: 'The upgrade job failed: its log is in CloudWatch, under the stream prefix upgrade',
  azure: 'The upgrade job failed: its log is in the Log Analytics workspace of Spyria',
  gcp: 'The upgrade job failed: its log is in Cloud Logging, under the upgrade job',
}

const awsServiceNames = { ecs: 'ECS', events: 'EventBridge' }

const asUpgradeError = <Result>(work: Promise<Result>) =>
  work.catch((error: unknown) => {
    if (error instanceof CloudIdentityMissing) throw new UpgraderUnreachable()
    if (error instanceof CloudRefused) throw new UpgradeRefused(error.message)
    throw error
  })

const answered = (response: Response, what: string) => asUpgradeError(answeredBy(response, what))

const awsJobOf = (job: Extract<UpgradeJob, { cloud: 'aws' }>, fetchWith: Fetch, environment: Environment): CloudJob => {
  const credentials = () => asUpgradeError(awsCredentialsOf(fetchWith, environment))
  const awsCall = async <Answer>(service: 'ecs' | 'events', target: string, payload: object) => {
    const host = `${service}.${job.region}.amazonaws.com`
    const body = JSON.stringify(payload)
    const headers = signedHeadersOf(await credentials(), {
      method: 'POST',
      host,
      path: '/',
      headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': target },
      body,
      region: job.region,
      service,
      now: new Date(),
    })
    return (await (
      await answered(
        await fetchWith(`https://${host}/`, { method: 'POST', headers, body }),
        `${awsServiceNames[service]} ${target.split('.')[1]}`,
      )
    ).json()) as Answer
  }
  const ecs = <Answer>(action: string, payload: object) =>
    awsCall<Answer>('ecs', `AmazonEC2ContainerServiceV20141113.${action}`, payload)
  type Task = { createdAt: number; lastStatus: string; containers?: { exitCode?: number }[] }
  return {
    start: async () => {
      const { FailedEntryCount: failed = 0, Entries: entries = [] } = await awsCall<{
        FailedEntryCount?: number
        Entries?: { ErrorMessage?: string }[]
      }>('events', 'AWSEvents.PutEvents', {
        Entries: [
          {
            EventBusName: job.eventBus,
            Source: upgradeRequest.source,
            DetailType: upgradeRequest.detailType,
            Detail: '{}',
          },
        ],
      })
      if (failed > 0)
        throw new UpgradeRefused(`EventBridge did not take the upgrade request: ${entries[0]?.ErrorMessage}`)
    },
    latest: async () => {
      const arns = (
        await Promise.all(
          ['RUNNING', 'STOPPED'].map((desiredStatus) =>
            ecs<{ taskArns: string[] }>('ListTasks', {
              cluster: job.cluster,
              family: job.taskDefinition,
              desiredStatus,
            }),
          ),
        )
      ).flatMap(({ taskArns }) => taskArns)
      if (arns.length === 0) return undefined
      const { tasks } = await ecs<{ tasks: Task[] }>('DescribeTasks', { cluster: job.cluster, tasks: arns })
      const task = tasks.toSorted((first, second) => second.createdAt - first.createdAt)[0]
      if (!task) return undefined
      const exitCode = task.containers?.[0]?.exitCode
      return {
        state: task.lastStatus !== 'STOPPED' ? 'running' : exitCode === 0 ? 'succeeded' : 'failed',
        startedAt: new Date(task.createdAt * 1000).toISOString(),
      }
    },
  }
}

const azureJobOf = (
  job: Extract<UpgradeJob, { cloud: 'azure' }>,
  fetchWith: Fetch,
  environment: Environment,
): CloudJob => {
  const groupUrl = `https://management.azure.com/subscriptions/${job.subscription}/resourceGroups/${job.resourceGroup}/providers`
  const jobUrl = `${groupUrl}/Microsoft.App/jobs/${job.job}`
  const triggerUrl = `${groupUrl}/Microsoft.Logic/workflows/${job.workflow}/triggers/${job.trigger}`
  const authorization = () => asUpgradeError(azureAuthorizationOf(fetchWith, environment, job.clientId))
  type JobExecution = { properties?: { status?: string; startTime?: string } }
  return {
    start: async () => {
      const { value: callbackUrl } = (await (
        await answered(
          await fetchWith(`${triggerUrl}/listCallbackUrl?api-version=2016-06-01`, {
            method: 'POST',
            headers: await authorization(),
          }),
          'Azure',
        )
      ).json()) as { value: string }
      await answered(
        await fetchWith(callbackUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
        'The upgrade workflow',
      )
    },
    latest: async () => {
      const { value = [] } = (await (
        await answered(
          await fetchWith(`${jobUrl}/executions?api-version=2024-03-01`, { headers: await authorization() }),
          'Azure',
        )
      ).json()) as { value?: JobExecution[] }
      const execution = value.toSorted((first, second) =>
        String(second.properties?.startTime).localeCompare(String(first.properties?.startTime)),
      )[0]?.properties
      if (!execution) return undefined
      const status = execution.status ?? ''
      return {
        state: ['Running', 'Processing'].includes(status) ? 'running' : status === 'Succeeded' ? 'succeeded' : 'failed',
        startedAt: execution.startTime ?? '',
      }
    },
  }
}

const gcpJobOf = (job: Extract<UpgradeJob, { cloud: 'gcp' }>, fetchWith: Fetch): CloudJob => {
  const jobUrl = `https://run.googleapis.com/v2/projects/${job.project}/locations/${job.region}/jobs/${job.job}`
  const authorization = () => asUpgradeError(gcpAuthorizationOf(fetchWith))
  type JobExecution = { createTime?: string; completionTime?: string; succeededCount?: number }
  return {
    start: async () => {
      await answered(
        await fetchWith(`${jobUrl}:run`, {
          method: 'POST',
          headers: { ...(await authorization()), 'content-type': 'application/json' },
          body: '{}',
        }),
        'Cloud Run',
      )
    },
    latest: async () => {
      const { executions = [] } = (await (
        await answered(
          await fetchWith(`${jobUrl}/executions?pageSize=5`, { headers: await authorization() }),
          'Cloud Run',
        )
      ).json()) as { executions?: JobExecution[] }
      const execution = executions.toSorted((first, second) =>
        String(second.createTime).localeCompare(String(first.createTime)),
      )[0]
      if (!execution) return undefined
      return {
        state: !execution.completionTime ? 'running' : (execution.succeededCount ?? 0) > 0 ? 'succeeded' : 'failed',
        startedAt: execution.createTime ?? '',
      }
    },
  }
}

const clockSlackMilliseconds = 10_000

const pendingRequestMilliseconds = 10 * 60_000

const whereToLookOf = (job: UpgradeJob) =>
  job.cloud === 'aws'
    ? `the failed invocations of the EventBridge rule ${job.taskDefinition} are in CloudWatch`
    : job.cloud === 'azure'
      ? `the run history of the Logic App ${job.workflow} says why`
      : `the executions of the Cloud Run job ${job.job} say why`

const hasStartedSince = (execution: Execution | undefined, since: number) =>
  execution !== undefined && Date.parse(execution.startedAt) >= since - clockSlackMilliseconds

const isBefore = (execution: Execution, release: Release | null) =>
  release !== null && Date.parse(execution.startedAt) < Date.parse(release.publishedAt)

export const createCloudUpgrader = (
  job: UpgradeJob,
  runningVersion: string,
  {
    fetchWith = fetch,
    environment = process.env,
    latestRelease = async () => null,
    startWait = { timeoutMilliseconds: 60_000, pollMilliseconds: 2000 },
  }: {
    fetchWith?: Fetch
    environment?: Environment
    latestRelease?: () => Promise<Release | null>
    startWait?: { timeoutMilliseconds: number; pollMilliseconds: number }
  } = {},
): Upgrader => {
  const cloudJob =
    job.cloud === 'aws'
      ? awsJobOf(job, fetchWith, environment)
      : job.cloud === 'azure'
        ? azureJobOf(job, fetchWith, environment)
        : gcpJobOf(job, fetchWith)
  let pendingRequestAt: number | undefined
  const isRequestPending = (latest: Execution | undefined) =>
    pendingRequestAt !== undefined &&
    Date.now() - pendingRequestAt < pendingRequestMilliseconds &&
    !hasStartedSince(latest, pendingRequestAt)
  const latestOrNothing = () => cloudJob.latest().catch(() => undefined)
  return {
    kind: 'cloud',
    status: async () => {
      const execution = await cloudJob.latest()
      if (!execution) return { isAvailable: true, upgrade: null }
      const release = await latestRelease()
      if (execution.state !== 'running' && (release === null || isBefore(execution, release)))
        return { isAvailable: true, upgrade: null }
      return {
        isAvailable: true,
        upgrade: {
          state: execution.state,
          from: runningVersion,
          to: release?.version ?? '',
          at: execution.startedAt,
          ...(execution.state === 'failed' && { message: failedMessageOf[job.cloud] }),
        },
      }
    },
    start: async () => {
      const latest = await cloudJob.latest()
      if (latest?.state === 'running') throw new UpgradeRefused('An upgrade of Spyria is already running')
      if (isRequestPending(latest))
        throw new UpgradeRefused(
          `The last upgrade request is still waiting for the cloud to start the job: ${whereToLookOf(job)}`,
        )
      const requestedAt = Date.now()
      await cloudJob.start()
      pendingRequestAt = requestedAt
      const deadline = requestedAt + startWait.timeoutMilliseconds
      while (Date.now() < deadline) {
        if (hasStartedSince(await latestOrNothing(), requestedAt)) return
        await Bun.sleep(startWait.pollMilliseconds)
      }
      throw new UpgradeNotStarted(
        `The cloud took the upgrade request but has not started the job yet: ${whereToLookOf(job)}. Spyria takes no other request for 10 minutes, so the job does not run twice.`,
      )
    },
  }
}
