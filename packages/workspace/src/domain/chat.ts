import { type ChatId, type ChatVisibility, isDirectChat, type MemberId, type WorkspaceId } from '@spyria/kernel'
import {
  BaseBranchNotWorkable,
  BranchChoiceConflict,
  BranchNeedsRepository,
  DirectChatNotArchivable,
  InvalidBranchName,
  SourceChatArchived,
} from './errors.ts'
import { isValidBranchName, workingBranchOf } from './github.ts'
import type { Name } from './name.ts'

export type Chat = Readonly<{
  id: ChatId
  workspaceId: WorkspaceId
  type: 'channel' | 'runtime'
  visibility: ChatVisibility
  name: Name
  ownerId: MemberId
  archived: boolean
  model: string | null
  reasoningEffort: string | null
  mode: 'dev' | 'non-dev' | null
  gitBranch: string | null
  repository: string | null
  baseBranch: string | null
  startBranch: string | null
  originChatId: ChatId | null
}>

export type ChatChange = Readonly<{
  type: 'chat.created' | 'chat.renamed' | 'chat.archived' | 'chat.visibility_changed'
  chat: Chat
  actorId: MemberId
}>

export const archivedChat = (chat: Chat): Chat => {
  if (isDirectChat(chat)) throw new DirectChatNotArchivable()
  return { ...chat, archived: true }
}

export const renamedChat = (chat: Chat, name: Name): Chat => ({ ...chat, name })

export const visibleChat = (chat: Chat, visibility: ChatVisibility): Chat => ({ ...chat, visibility })

type StartedChatFields = { id: ChatId; name: Name; ownerId: MemberId }

export type BranchChoice = Readonly<{ workingBranch: string | null; startBranch: string | null }>

const requireBranchName = (source: Chat, branch: string) => {
  if (source.mode !== 'dev') throw new BranchNeedsRepository()
  if (!isValidBranchName(branch)) throw new InvalidBranchName(branch)
}

const requireUsableChoice = (source: Chat, { workingBranch, startBranch }: BranchChoice) => {
  if (workingBranch !== null && startBranch !== null) throw new BranchChoiceConflict()
  if (startBranch !== null) requireBranchName(source, startBranch)
  if (workingBranch === null) return
  requireBranchName(source, workingBranch)
  if (workingBranch === source.baseBranch) throw new BaseBranchNotWorkable(workingBranch)
}

const continuedDevFieldsOf = (
  source: Chat,
  { id, name }: StartedChatFields,
  { workingBranch, startBranch }: BranchChoice,
) =>
  source.mode === 'dev'
    ? {
        mode: source.mode,
        repository: source.repository,
        baseBranch: source.baseBranch,
        gitBranch: workingBranch ?? workingBranchOf(name, id),
        startBranch,
      }
    : { mode: null, gitBranch: null, repository: null, baseBranch: null, startBranch: null }

export const startRuntimeChat = (source: Chat, fields: StartedChatFields, choice: BranchChoice): Chat => {
  if (source.archived) throw new SourceChatArchived()
  requireUsableChoice(source, choice)
  return {
    ...fields,
    workspaceId: source.workspaceId,
    type: 'runtime',
    visibility: 'private',
    model: null,
    reasoningEffort: null,
    ...continuedDevFieldsOf(source, fields, choice),
    originChatId: source.id,
    archived: false,
  }
}

export const devChat = (chat: Chat, repository: string, baseBranch: string): Chat => ({
  ...chat,
  mode: 'dev',
  repository,
  baseBranch,
  gitBranch: workingBranchOf(chat.name, chat.id),
})
