import { blankKind, DomainError, errorKind } from '@spyria/kernel'

class RuntimeError extends DomainError {}

export class HostRefused extends RuntimeError {}

export const MachineAlreadyAdded = errorKind(
  'machine_already_added',
  () => 'Your machine is already added: remove it first',
  RuntimeError,
)
export const LocalSessionsOff = errorKind(
  'local_sessions_off',
  () => "Your workspace turned off sessions on members' machines",
  RuntimeError,
)
export const NotCurrentWorkspace = errorKind(
  'not_current_workspace',
  () => 'A runtime host can only be managed in the current workspace',
  RuntimeError,
)
export const BlankHostName = blankKind('blank_host_name', 'A host name', RuntimeError)
export const HostNameTooLong = errorKind(
  'host_name_too_long',
  () => 'A host name has at most 60 characters',
  RuntimeError,
)
export const HostNotFound = errorKind(
  'host_not_found',
  (hostId: string) => `Runtime host ${hostId} was not found`,
  RuntimeError,
)
export const CodeNotRenewable = errorKind(
  'code_not_renewable',
  () => 'Only a host still waiting for its first connection, or your offline machine, gets a new command',
  RuntimeError,
)
export const CodeNotValid = errorKind('code_not_valid', () => 'This code is not valid', HostRefused)
export const CodeAlreadyUsed = errorKind('code_already_used', () => 'This code was already used', HostRefused)
export const CodeExpired = errorKind('code_expired', () => 'This code has expired', HostRefused)
export const HostRemoved = errorKind('host_removed', () => 'This host was removed', HostRefused)
export const HostRemovedWithRuntimes = errorKind(
  'host_removed_with_runtimes',
  () => 'This host was removed with its runtimes and their files',
  HostRefused,
)
export const HostNotRegistered = errorKind('host_not_registered', () => 'This host is not registered', HostRefused)
export class HostNotConnected extends Error {
  constructor(readonly hostId: string) {
    super(`Runtime host ${hostId} is not connected`)
  }
}
export class HostDisconnected extends HostNotConnected {
  override readonly message = 'The runtime host disconnected'
}
export const HostMarkedOffline = errorKind(
  'host_marked_offline',
  () => 'This host was marked offline after missing its heartbeats: say hello again',
  RuntimeError,
)
export const HostOutOfDate = errorKind(
  'host_out_of_date',
  (updateCommand: string) => `This host is out of date: update it with ${updateCommand}`,
  HostRefused,
)
export const PairedAsMachine = errorKind(
  'paired_as_machine',
  () => 'This host was paired as your machine: restart spyria-host with --personal',
  HostRefused,
)
export const PairedAsWorkspaceHost = errorKind(
  'paired_as_workspace_host',
  () => 'This host was paired as a workspace host: restart spyria-host without --personal',
  HostRefused,
)
export const HarnessInstallFailed = errorKind('harness_install_failed', (reason: string) => reason, RuntimeError)
export const AgentOutOfDate = errorKind(
  'agent_out_of_date',
  (protocolVersion: number) => `spyria-agent speaks protocol ${protocolVersion}`,
  RuntimeError,
)
export const RuntimeNotFound = errorKind(
  'runtime_not_found',
  (runtimeId: string) => `Runtime ${runtimeId} was not found`,
  RuntimeError,
)
export const TransitionRefused = errorKind(
  'transition_refused',
  (from: string, to: string) => `A runtime cannot go from ${from} to ${to}`,
  RuntimeError,
)
export const RuntimeNotReady = errorKind(
  'runtime_not_ready',
  (runtimeId: string) => `Runtime ${runtimeId} was not ready in time`,
  RuntimeError,
)
export const RetryRefused = errorKind(
  'retry_refused',
  () => 'Only a runtime that could not start can be retried',
  RuntimeError,
)
export const RuntimeChatArchived = errorKind(
  'runtime_chat_archived',
  () => 'This chat is archived: it starts no runtime',
  RuntimeError,
)
export const SpyriaAgentRefused = errorKind(
  'spyria_agent_refused',
  (request: string, status: number) => `spyria-agent answered ${request} with ${status}`,
  RuntimeError,
)
export const RepositoryAccessMissing = errorKind(
  'repository_access_missing',
  () => 'No GitHub App can clone the repository',
  RuntimeError,
)
export const HostOffline = errorKind('host_offline', () => 'This host is offline', RuntimeError)
export const HostTooOldToUpdate = errorKind(
  'host_too_old_to_update',
  () => 'This host updates with the command: it is too old to update itself',
  RuntimeError,
)
export const HostUpdateRefused = errorKind('host_update_refused', (reason: string) => reason, RuntimeError)
export const RuntimeHostsNotOnPlan = errorKind(
  'runtime_hosts_not_on_plan',
  () =>
    "The free plan runs agents on members' own machines only, not on runtime hosts. An Admin can upgrade to Team to add one.",
  RuntimeError,
)
export const HostNotOnPlan = errorKind(
  'host_not_on_plan',
  () =>
    "This workspace is on the free plan, which runs agents on members' own machines only: an Admin can upgrade to Team to pair this host",
  HostRefused,
)
export const CreatedHostsOff = errorKind(
  'created_hosts_off',
  () => 'This Spyria cannot create hosts: add a runtime host on a machine of your own',
  RuntimeError,
)
export const CreatedHostLimitReached = errorKind(
  'created_host_limit_reached',
  (limit: number) =>
    limit === 1
      ? 'This workspace already has the host Spyria can create for it'
      : `This workspace already has ${limit} created hosts`,
  RuntimeError,
)
export const NotACreatedHost = errorKind(
  'not_a_created_host',
  (hostId: string) => `Runtime host ${hostId} was not created by Spyria`,
  RuntimeError,
)
export const RestartRefused = errorKind(
  'restart_refused',
  () => 'Restart a host only while it runs and no chat runs on it',
  RuntimeError,
)
export const MachineRefused = errorKind('machine_refused', (reason: string) => reason, RuntimeError)
export const MachineStillChanging = errorKind(
  'machine_still_changing',
  () => 'The cloud did not finish changing the machine in time',
  RuntimeError,
)
export const MachineBeingDeleted = errorKind(
  'machine_being_deleted',
  () => 'The machine that did not connect is still being deleted: try again in a minute',
  RuntimeError,
)
export const CreatedHostRequestInvalid = errorKind(
  'created_host_request_invalid',
  () => 'Give the host a name, a size and when it stops while idle',
  RuntimeError,
)
export const RuntimeHoursUsedUp = errorKind(
  'runtime_hours_used_up',
  () =>
    "This workspace used this month's hours of this host size and its limit on extra hours: an Admin can raise the limit in Workspace settings › Plan and billing",
  RuntimeError,
)
export const UnpaidRuntimeHoursUsedUp = errorKind(
  'unpaid_runtime_hours_used_up',
  () =>
    "This workspace used this month's hours of this host size, and its extra hours are paused until the last invoice of extra hours is paid: an Admin can pay it from Workspace settings › Plan and billing",
  RuntimeError,
)
export const TrialRuntimeHoursUsedUp = errorKind(
  'trial_runtime_hours_used_up',
  () =>
    'This workspace used the hours of this host size included in its Team trial: more come with the first paid month',
  RuntimeError,
)
