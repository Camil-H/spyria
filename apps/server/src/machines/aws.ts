import type { MachineCloud, MachinePowerState, MachineSize } from '@spyria/runtime/server'
import { signedHeadersOf } from '../cloud/aws-signature.ts'
import { awsCredentialsOf, CloudRefused } from '../cloud/identity.ts'
import { type MachineCloudContext, machineNameOf } from './machine-context.ts'

export type AwsMachineSettings = { cloud: 'aws'; region: string; launchTemplateId: string }

type XmlElement = { name: string; text: string; children: XmlElement[] }

export const awsInstanceTypes: Record<MachineSize, string> = {
  small: 'm7g.large',
  medium: 'm7g.xlarge',
  large: 'm7g.2xlarge',
}
export const createdHostTag = 'spyria:created-host'
const liveInstanceStates = ['pending', 'running', 'stopping', 'stopped']
const apiVersion = '2016-11-15'
const maximumMessageLength = 300
const instanceGone = 'InvalidInstanceID.NotFound'

type Instance = { id: string; state: string }

const powerOf = (instances: Instance[]): MachinePowerState => {
  if (instances.length === 0) return 'missing'
  if (instances.some(({ state }) => state === 'pending' || state === 'stopping')) return 'changing'
  return instances.some(({ state }) => state === 'running') ? 'running' : 'stopped'
}

const namedEntities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const decodedXml = (text: string) =>
  text.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (entity, name: string) => {
    if (name.startsWith('#x')) return String.fromCodePoint(Number.parseInt(name.slice(2), 16))
    if (name.startsWith('#')) return String.fromCodePoint(Number(name.slice(1)))
    return namedEntities[name] ?? entity
  })

export const parsedXml = (xml: string): XmlElement => {
  const root: XmlElement = { name: '', text: '', children: [] }
  const open = [root]
  for (const [, closing, name, selfClosing, text] of xml.matchAll(
    /<[?!][^>]*>|<(\/?)([A-Za-z_][\w.:-]*)[^>]*?(\/?)>|([^<]+)/g,
  )) {
    const current = open.at(-1) ?? root
    if (text !== undefined) current.text += decodedXml(text)
    else if (closing) open.pop()
    else if (name) {
      const element: XmlElement = { name, text: '', children: [] }
      current.children.push(element)
      if (!selfClosing) open.push(element)
    }
  }
  return root
}

const childOf = (element: XmlElement | undefined, name: string) =>
  element?.children.find((child) => child.name === name)
const textAt = (element: XmlElement | undefined, ...path: string[]) => path.reduce(childOf, element)?.text.trim() ?? ''
const descendantsNamed = (element: XmlElement, name: string): XmlElement[] =>
  element.children.flatMap((child) => (child.name === name ? [child] : descendantsNamed(child, name)))

const withoutSecrets = (text: string, secrets: string[]) =>
  secrets.filter(Boolean).reduce((redacted, secret) => redacted.replaceAll(secret, '[hidden]'), text)

class Ec2Refused extends CloudRefused {
  constructor(
    action: string,
    status: number,
    readonly code: string,
    message: string,
  ) {
    super(`EC2 ${action}`, status, `${code}: ${message}`.slice(0, maximumMessageLength))
  }
}

const tagParametersOf = (index: number, resourceType: string, tags: Record<string, string>) =>
  Object.fromEntries([
    [`TagSpecification.${index}.ResourceType`, resourceType],
    ...Object.entries(tags).flatMap(([key, value], tagIndex) => [
      [`TagSpecification.${index}.Tag.${tagIndex + 1}.Key`, key],
      [`TagSpecification.${index}.Tag.${tagIndex + 1}.Value`, value],
    ]),
  ])

export const createAwsMachineCloud = (settings: AwsMachineSettings, context: MachineCloudContext): MachineCloud => {
  const host = `ec2.${settings.region}.amazonaws.com`
  const ec2 = async (action: string, parameters: Record<string, string>, secrets: string[] = []) => {
    const body = new URLSearchParams({ Action: action, Version: apiVersion, ...parameters }).toString()
    const headers = signedHeadersOf(await awsCredentialsOf(context.fetchWith, context.environment), {
      method: 'POST',
      host,
      path: '/',
      headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
      body,
      region: settings.region,
      service: 'ec2',
      now: context.now(),
    })
    const response = await context.fetchWith(`https://${host}/`, { method: 'POST', headers, body })
    const answer = parsedXml(await response.text())
    if (response.ok) return answer
    const [error] = descendantsNamed(answer, 'Error')
    throw new Ec2Refused(
      action,
      response.status,
      textAt(error, 'Code') || 'UnknownError',
      withoutSecrets(textAt(error, 'Message'), secrets),
    )
  }
  const instanceParameters = (instances: Instance[]) =>
    Object.fromEntries(instances.map(({ id }, index) => [`InstanceId.${index + 1}`, id]))
  const liveInstancesOf = async (hostId: string): Promise<Instance[]> => {
    const answer = await ec2('DescribeInstances', {
      'Filter.1.Name': `tag:${createdHostTag}`,
      'Filter.1.Value.1': context.deployment,
      'Filter.2.Name': 'tag:spyria:host',
      'Filter.2.Value.1': hostId,
      'Filter.3.Name': 'instance-state-name',
      ...Object.fromEntries(liveInstanceStates.map((state, index) => [`Filter.3.Value.${index + 1}`, state])),
    })
    return descendantsNamed(answer, 'instancesSet').flatMap((set) =>
      set.children.map((item) => ({ id: textAt(item, 'instanceId'), state: textAt(item, 'instanceState', 'name') })),
    )
  }
  const onLiveInstances = async (hostId: string, action: string) => {
    const instances = await liveInstancesOf(hostId)
    if (instances.length > 0) await ec2(action, instanceParameters(instances))
  }
  return {
    create: async ({ workspaceId, hostId, size, claimUrl, createKey }) => {
      if ((await liveInstancesOf(hostId)).length > 0) return
      const userData = await context.userDataOf(claimUrl)
      const encodedUserData = Buffer.from(userData).toString('base64')
      const tags = {
        [createdHostTag]: context.deployment,
        'spyria:workspace': workspaceId,
        'spyria:host': hostId,
        Name: machineNameOf(context.deployment, hostId),
      }
      await ec2(
        'RunInstances',
        {
          'LaunchTemplate.LaunchTemplateId': settings.launchTemplateId,
          'LaunchTemplate.Version': '$Default',
          InstanceType: awsInstanceTypes[size],
          MinCount: '1',
          MaxCount: '1',
          ClientToken: createKey,
          UserData: encodedUserData,
          ...tagParametersOf(1, 'instance', tags),
          ...tagParametersOf(2, 'volume', tags),
        },
        [claimUrl, userData, encodedUserData],
      )
    },
    start: (hostId) => onLiveInstances(hostId, 'StartInstances'),
    stop: (hostId) => onLiveInstances(hostId, 'StopInstances'),
    resize: async (hostId, size) => {
      for (const { id } of await liveInstancesOf(hostId))
        await ec2('ModifyInstanceAttribute', { InstanceId: id, 'InstanceType.Value': awsInstanceTypes[size] })
    },
    remove: (hostId) =>
      onLiveInstances(hostId, 'TerminateInstances').catch((error: unknown) => {
        if (!(error instanceof Ec2Refused && error.code === instanceGone)) throw error
      }),
    stateOf: async (hostId) => powerOf(await liveInstancesOf(hostId)),
  }
}
