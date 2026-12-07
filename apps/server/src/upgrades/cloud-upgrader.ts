import { type AwsCredentials, signedHeadersOf } from './aws-signature.ts'
import { UpgradeRefused, UpgraderUnreachable } from './errors.ts'
import type { Upgrader, UpgradeStatus } from './upgrader.ts'

export type UpgradeJob =
  | {
      cloud: 'aws'
      region: string
      cluster: string
      taskDefinition: string
      subnets: string[]
      securityGroups: string[]
    }
  | { cloud: 'azure'; subscription: string; resourceGroup: string; job: string; image: string; clientId: string }
  | { cloud: 'gcp'; project: string; region: string; job: string }

type Fetch = (url: string, init?: RequestInit) => Promise<Response>
type Execution = { state: UpgradeStatus['state']; startedAt: string; args: readonly string[] }
type CloudJob = { start: (args: string[]) => Promise<void>; latest: () => Promise<Execution | undefined> }

const failedMessageOf: Record<UpgradeJob['cloud'], string> = {
  aws: 'The upgrade job failed: its log is in CloudWatch, under the stream prefix upgrade',
  azure: 'The upgrade job failed: its log is in the Log Analytics workspace of Spyria',
  gcp: 'The upgrade job failed: its log is in Cloud Logging, under the upgrade job',
}

const answered = async (response: Response, what: string) => {
  if (response.ok) return response
  throw new UpgradeRefused(`${what} answered ${response.status}: ${(await response.text()).slice(0, 300)}`)
}

const awsJobOf = (job: Extract<UpgradeJob, { cloud: 'aws' }>, fetchWith: Fetch, environment: Environment): CloudJob => {
  const credentials = async (): Promise<AwsCredentials> => {
    const path = environment.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI
    if (!path) throw new UpgraderUnreachable()
    const answer = (await (await answered(await fetchWith(`http://169.254.170.2${path}`), 'The task role')).json()) as {
      AccessKeyId: string
      SecretAccessKey: string
      Token?: string
    }
    return { accessKeyId: answer.AccessKeyId, secretAccessKey: answer.SecretAccessKey, sessionToken: answer.Token }
  }
  const ecs = async <Answer>(action: string, payload: object) => {
    const host = `ecs.${job.region}.amazonaws.com`
    const body = JSON.stringify(payload)
    const headers = signedHeadersOf(await credentials(), {
      method: 'POST',
      host,
      path: '/',
      headers: {
        'content-type': 'application/x-amz-json-1.1',
        'x-amz-target': `AmazonEC2ContainerServiceV20141113.${action}`,
      },
      body,
      region: job.region,
      service: 'ecs',
      now: new Date(),
    })
    return (await (
      await answered(await fetchWith(`https://${host}/`, { method: 'POST', headers, body }), `ECS ${action}`)
    ).json()) as Answer
  }
  type Task = {
    createdAt: number
    lastStatus: string
    containers?: { exitCode?: number }[]
    overrides?: { containerOverrides?: { command?: string[] }[] }
  }
  return {
    start: async (args) => {
      const { failures = [] } = await ecs<{ failures?: { reason?: string }[] }>('RunTask', {
        cluster: job.cluster,
        taskDefinition: job.taskDefinition,
        launchType: 'FARGATE',
        count: 1,
        networkConfiguration: {
          awsvpcConfiguration: { subnets: job.subnets, securityGroups: job.securityGroups, assignPublicIp: 'ENABLED' },
        },
        overrides: { containerOverrides: [{ name: 'upgrade', command: args }] },
      })
      if (failures.length > 0) throw new UpgradeRefused(`ECS did not start the upgrade job: ${failures[0]?.reason}`)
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
        args: task.overrides?.containerOverrides?.[0]?.command ?? [],
      }
    },
  }
}

const azureJobOf = (
  job: Extract<UpgradeJob, { cloud: 'azure' }>,
  fetchWith: Fetch,
  environment: Environment,
): CloudJob => {
  const jobUrl = `https://management.azure.com/subscriptions/${job.subscription}/resourceGroups/${job.resourceGroup}/providers/Microsoft.App/jobs/${job.job}`
  const apiVersion = 'api-version=2024-03-01'
  const authorization = async () => {
    const { IDENTITY_ENDPOINT: endpoint, IDENTITY_HEADER: header } = environment
    if (!endpoint || !header) throw new UpgraderUnreachable()
    const query = new URLSearchParams({
      resource: 'https://management.azure.com/',
      'api-version': '2019-08-01',
      client_id: job.clientId,
    })
    const answer = await answered(
      await fetchWith(`${endpoint}?${query}`, { headers: { 'x-identity-header': header } }),
      'The managed identity',
    )
    return { authorization: `Bearer ${((await answer.json()) as { access_token: string }).access_token}` }
  }
  type JobExecution = {
    properties?: { status?: string; startTime?: string; template?: { containers?: { args?: string[] }[] } }
  }
  return {
    start: async (args) => {
      const headers = await authorization()
      const { properties } = (await (
        await answered(await fetchWith(`${jobUrl}?${apiVersion}`, { headers }), 'Azure')
      ).json()) as { properties?: { template?: { containers?: { name?: string }[]; initContainers?: unknown[] } } }
      const template = properties?.template ?? {}
      await answered(
        await fetchWith(`${jobUrl}/start?${apiVersion}`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            ...(template.initContainers && { initContainers: template.initContainers }),
            containers: (template.containers ?? []).map((container) =>
              container.name === 'upgrade' ? { ...container, args } : container,
            ),
          }),
        }),
        'Azure',
      )
    },
    latest: async () => {
      const { value = [] } = (await (
        await answered(
          await fetchWith(`${jobUrl}/executions?${apiVersion}`, { headers: await authorization() }),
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
        args: execution.template?.containers?.[0]?.args ?? [],
      }
    },
  }
}

const gcpJobOf = (job: Extract<UpgradeJob, { cloud: 'gcp' }>, fetchWith: Fetch): CloudJob => {
  const jobUrl = `https://run.googleapis.com/v2/projects/${job.project}/locations/${job.region}/jobs/${job.job}`
  const authorization = async () => {
    const answer = await answered(
      await fetchWith('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {
        headers: { 'metadata-flavor': 'Google' },
      }),
      'The metadata server',
    )
    return { authorization: `Bearer ${((await answer.json()) as { access_token: string }).access_token}` }
  }
  type JobExecution = {
    createTime?: string
    completionTime?: string
    succeededCount?: number
    template?: { containers?: { args?: string[] }[] }
  }
  return {
    start: async (args) => {
      await answered(
        await fetchWith(`${jobUrl}:run`, {
          method: 'POST',
          headers: { ...(await authorization()), 'content-type': 'application/json' },
          body: JSON.stringify({ overrides: { containerOverrides: [{ args }] } }),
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
        args: execution.template?.containers?.[0]?.args ?? [],
      }
    },
  }
}

type Environment = Record<string, string | undefined>

export const upgradeArgsOf = (cloud: UpgradeJob['cloud'], version: string, from: string) => [
  'cloud-upgrade',
  cloud,
  version,
  '--from',
  from,
]

export const createCloudUpgrader = (
  job: UpgradeJob,
  runningVersion: string,
  { fetchWith = fetch, environment = process.env }: { fetchWith?: Fetch; environment?: Environment } = {},
): Upgrader => {
  const cloudJob =
    job.cloud === 'aws'
      ? awsJobOf(job, fetchWith, environment)
      : job.cloud === 'azure'
        ? azureJobOf(job, fetchWith, environment)
        : gcpJobOf(job, fetchWith)
  return {
    kind: 'cloud',
    status: async () => {
      const execution = await cloudJob.latest()
      const [, , to = '', , from = ''] = execution?.args ?? []
      if (!execution || !to) return { isAvailable: true, upgrade: null }
      return {
        isAvailable: true,
        upgrade: {
          state: execution.state,
          from,
          to,
          at: execution.startedAt,
          ...(execution.state === 'failed' && { message: failedMessageOf[job.cloud] }),
        },
      }
    },
    start: async (version) => {
      const latest = await cloudJob.latest()
      if (latest?.state === 'running') throw new UpgradeRefused('An upgrade of Spyria is already running')
      await cloudJob.start(upgradeArgsOf(job.cloud, version, runningVersion))
    },
  }
}
