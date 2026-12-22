import type { ChatId, ChatVisibility, MemberId, WorkspaceId } from '@spyria/kernel'
import { BaseBranchNotWorkable, BranchNeedsRepository, InvalidBranchName, SourceChatArchived } from './errors.ts'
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
  originChatId: ChatId | null
}>

export type ChatChange = Readonly<{
  type: 'chat.created' | 'chat.renamed' | 'chat.archived' | 'chat.visibility_changed'
  chat: Chat
  actorId: MemberId
}>

export const archivedChat = (chat: Chat): Chat => ({ ...chat, archived: true })

export const renamedChat = (chat: Chat, name: Name): Chat => ({ ...chat, name })

export const visibleChat = (chat: Chat, visibility: ChatVisibility): Chat => ({ ...chat, visibility })

type StartedChatFields = { id: ChatId; name: Name; ownerId: MemberId }

const requireUsableBranch = (source: Chat, branch: string) => {
  if (source.mode !== 'dev') throw new BranchNeedsRepository()
  if (!isValidBranchName(branch)) throw new InvalidBranchName(branch)
  if (branch === source.baseBranch) throw new BaseBranchNotWorkable(branch)
}

const continuedDevFieldsOf = (source: Chat, { id, name }: StartedChatFields, workingBranch: string | null) =>
  source.mode === 'dev'
    ? {
        mode: source.mode,
        repository: source.repository,
        baseBranch: source.baseBranch,
        gitBranch: workingBranch ?? workingBranchOf(name, id),
      }
    : { mode: null, gitBranch: null, repository: null, baseBranch: null }

export const startRuntimeChat = (source: Chat, fields: StartedChatFields, workingBranch: string | null): Chat => {
  if (source.archived) throw new SourceChatArchived()
  if (workingBranch !== null) requireUsableBranch(source, workingBranch)
  return {
    ...fields,
    workspaceId: source.workspaceId,
    type: 'runtime',
    visibility: 'private',
    model: null,
    reasoningEffort: null,
    ...continuedDevFieldsOf(source, fields, workingBranch),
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
