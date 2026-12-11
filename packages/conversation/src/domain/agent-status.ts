import { agentNotices, stoppedByPrefix } from './agent-events.ts'

export type AgentStatus = 'working' | 'waiting' | 'error' | 'sleeping' | 'done'
type AgentActivity = Readonly<{
  kind: 'member' | 'agent' | 'step' | 'notice'
  body: string
  step: Readonly<{ type: string; [field: string]: unknown }> | null
}>

export const agentStatusLabels: Record<AgentStatus, string> = {
  working: 'The agent is working',
  waiting: 'The agent is waiting for an answer',
  error: 'The agent stopped with an error',
  sleeping: 'The agent is asleep',
  done: 'The agent is done',
}

export const isOpenQuestion = (step: AgentActivity['step']) =>
  step?.type === 'question' && step.closed === undefined && step.answers === undefined && step.approved === undefined

const isInformationalNotice = (body: string) => body.startsWith(stoppedByPrefix) || body === agentNotices.newSession

const isFailure = ({ kind, body, step }: AgentActivity) =>
  (kind === 'step' && step?.type === 'error') || (kind === 'notice' && !isInformationalNotice(body))

export const agentStatusOf = ({
  isTurnActive,
  isRuntimeAsleep,
  latestActivity,
}: {
  isTurnActive: boolean
  isRuntimeAsleep: boolean
  latestActivity: AgentActivity | undefined
}): AgentStatus | null => {
  if (latestActivity && isOpenQuestion(latestActivity.step)) return 'waiting'
  if (isTurnActive) return 'working'
  if (!latestActivity) return null
  if (isFailure(latestActivity)) return 'error'
  return isRuntimeAsleep ? 'sleeping' : 'done'
}

type Answerer = Readonly<{ memberId: string; mayPrompt: boolean }>

export const isAnswerableBy = (step: AgentActivity['step'], { memberId, mayPrompt }: Answerer) => {
  if (!isOpenQuestion(step)) return false
  if (step?.kind !== 'approval') return mayPrompt
  const approval = step.approval as { answererId?: unknown } | undefined
  return approval?.answererId === memberId
}
