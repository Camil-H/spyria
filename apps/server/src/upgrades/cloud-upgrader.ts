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
import { CloudUnanswered, CloudUnavailable, UpgradeRefused, UpgraderUnreachable } from './errors.ts'
import type { UpgradeRequest } from './upgrade-requests.ts'
import type { Upgrader, UpgradeStatus } from './upgrader.ts'
import { isNewerVersion } from './versions.ts'

export type UpgradeJob =
  | { cloud: 'aws'; region: string; cluster: string; taskDefinition: string; eventBus: string; eventRule: string }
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
type CloudJob = { start: () => Promise<void>; runs: () => Promise<Execution[]> }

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
    if (error instanceof CloudRefused && (error.status >= 500 || error.status === 429))
      throw new CloudUnavailable(error.message)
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
    runs: async () => {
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
      if (arns.length === 0) return []
      const { tasks } = await ecs<{ tasks: Task[] }>('DescribeTasks', { cluster: job.cluster, tasks: arns })
      return tasks.map((task): Execution => {
        const exitCode = task.containers?.[0]?.exitCode
        return {
          state: task.lastStatus !== 'STOPPED' ? 'running' : exitCode === 0 ? 'succeeded' : 'failed',
          startedAt: new Date(task.createdAt * 1000).toISOString(),
        }
      })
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
    runs: async () => {
      const { value = [] } = (await (
        await answered(
          await fetchWith(`${jobUrl}/executions?api-version=2024-03-01`, { headers: await authorization() }),
          'Azure',
        )
      ).json()) as { value?: JobExecution[] }
      return value.map(({ properties: execution }): Execution => {
        const status = execution?.status ?? ''
        return {
          state: ['Running', 'Processing'].includes(status)
            ? 'running'
            : status === 'Succeeded'
              ? 'succeeded'
              : 'failed',
          startedAt: execution?.startTime ?? '',
        }
      })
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
    runs: async () => {
      const { executions = [] } = (await (
        await answered(
          await fetchWith(`${jobUrl}/executions?pageSize=5`, { headers: await authorization() }),
          'Cloud Run',
        )
      ).json()) as { executions?: JobExecution[] }
      return executions.map(
        (execution): Execution => ({
          state: !execution.completionTime ? 'running' : (execution.succeededCount ?? 0) > 0 ? 'succeeded' : 'failed',
          startedAt: execution.createTime ?? '',
        }),
      )
    },
  }
}

const clockSlackMilliseconds = 10_000
const startWindowMilliseconds = 5 * 60_000
export const statusDeadlineMilliseconds = 5_000
const startDeadlineMilliseconds = 30_000
const statePreference: UpgradeStatus['state'][] = ['running', 'succeeded', 'failed']

const unseenRunMessageOf = (job: UpgradeJob) =>
  job.cloud === 'aws'
    ? `The upgrade job did not start or did not finish: the failed invocations of the EventBridge rule ${job.eventRule}, and the job's log under the stream prefix upgrade, are in CloudWatch`
    : job.cloud === 'azure'
      ? `The upgrade job did not start or did not finish: the run history of the Logic App ${job.workflow} and the Log Analytics workspace of Spyria say why`
      : `The upgrade job did not start or did not finish: the executions of the Cloud Run job ${job.job} and Cloud Logging say why`

const withinDeadline = <Result>(
  fetchWith: Fetch,
  deadlineMilliseconds: number,
  work: (deadlineFetch: Fetch) => Promise<Result>,
) => {
  const signal = AbortSignal.timeout(deadlineMilliseconds)
  const unanswered = () => new CloudUnanswered(deadlineMilliseconds / 1000)
  const deadline = new Promise<never>((_resolve, reject) =>
    signal.addEventListener('abort', () => reject(unanswered()), { once: true }),
  )
  const deadlineFetch: Fetch = (url, init) => fetchWith(url, { ...init, signal })
  return Promise.race([work(deadlineFetch), deadline]).catch((error: unknown) => {
    if (signal.aborted) throw unanswered()
    throw error
  })
}

const runsSinceOf = (request: UpgradeRequest, runs: Execution[]) =>
  runs
    .filter((run) => Date.parse(run.startedAt) >= Date.parse(request.requestedAt) - clockSlackMilliseconds)
    .toSorted(
      (first, second) =>
        statePreference.indexOf(first.state) - statePreference.indexOf(second.state) ||
        second.startedAt.localeCompare(first.startedAt),
    )

const upgradeOf = (
  job: UpgradeJob,
  runningVersion: string | undefined,
  request: UpgradeRequest | undefined,
  runs: Execution[],
  now: number,
): UpgradeStatus | null => {
  if (!request || request.outcome === 'refused') return null
  if (runningVersion !== undefined && !isNewerVersion(request.version, runningVersion)) return null
  const versions = { from: request.fromVersion, to: request.version }
  const [run] = runsSinceOf(request, runs)
  if (run)
    return {
      state: run.state,
      ...versions,
      at: run.startedAt,
      ...(run.state === 'failed' && { message: failedMessageOf[job.cloud] }),
    }
  if (request.outcome === 'queued') return null
  if (now - Date.parse(request.requestedAt) < startWindowMilliseconds)
    return { state: 'running', ...versions, at: request.requestedAt }
  return { state: 'failed', ...versions, at: request.requestedAt, message: unseenRunMessageOf(job) }
}

export const createCloudUpgrader = (
  job: UpgradeJob,
  {
    runningVersion,
    fetchWith = fetch,
    environment = process.env,
    now = Date.now,
    deadlinesMilliseconds = { status: statusDeadlineMilliseconds, start: startDeadlineMilliseconds },
  }: {
    runningVersion?: string
    fetchWith?: Fetch
    environment?: Environment
    now?: () => number
    deadlinesMilliseconds?: { status: number; start: number }
  } = {},
): Upgrader => {
  const cloudJobWith = (deadlineFetch: Fetch) =>
    job.cloud === 'aws'
      ? awsJobOf(job, deadlineFetch, environment)
      : job.cloud === 'azure'
        ? azureJobOf(job, deadlineFetch, environment)
        : gcpJobOf(job, deadlineFetch)
  const withCloudJob = <Result>(deadlineMilliseconds: number, work: (cloudJob: CloudJob) => Promise<Result>) =>
    withinDeadline(fetchWith, deadlineMilliseconds, (deadlineFetch) => work(cloudJobWith(deadlineFetch)))
  return {
    kind: 'cloud',
    status: (latestRequest) =>
      withCloudJob(deadlinesMilliseconds.status, async (cloudJob) => ({
        isAvailable: true,
        upgrade: upgradeOf(job, runningVersion, latestRequest, await cloudJob.runs(), now()),
      })),
    start: (_version, request, { isLate }) =>
      withCloudJob(deadlinesMilliseconds.start, async (cloudJob) => {
        const runs = await cloudJob.runs()
        if (runsSinceOf(request, runs).length > 0) return 'sent'
        if (isLate) return 'not sent'
        if (runs.some((run) => run.state === 'running'))
          throw new UpgradeRefused('An upgrade of Spyria is already running')
        await cloudJob.start()
        return 'sent'
      }),
  }
}
