import type { ServerTransaction } from '@rocicorp/zero'
import type { Transact, ZeroContext } from '@spyria/db/zero-queries'
import { type ChatVisibility, memberId, projectId, type WorkspaceId } from '@spyria/kernel'
import type { GitHubRepositories } from '../contracts/repositories.ts'
import { type DevChatInput, existingBranchOf, repositoryNameOf } from '../domain/github.ts'
import { Name } from '../domain/name.ts'
import { createZeroTransactor } from '../integrations/zero-transactor.ts'
import { closeWorkspaceByOperator, operatorJob } from '../operations/close-workspace-by-operator.ts'
import { createChat } from '../operations/create-chat.ts'
import { resumeWorkspaceByOperator, suspendWorkspaceByOperator } from '../operations/suspend-workspace-by-operator.ts'

const textOf = (value: unknown) => (typeof value === 'string' ? value : '')
const requestedVisibilityOf = (value: unknown): ChatVisibility | undefined =>
  value === 'public' || value === 'private' ? value : undefined

export const createDevChatFromRequest = async (
  transact: Transact,
  context: ZeroContext,
  body: unknown,
  github: GitHubRepositories,
) => {
  const input = (body ?? {}) as Partial<DevChatInput>
  const name = Name(textOf(input.name))
  const repository = repositoryNameOf(textOf(input.repository))
  const baseBranch = existingBranchOf(repository, await github.branches(repository), textOf(input.baseBranch))
  const id = crypto.randomUUID()
  await transact((tx) =>
    createChat(
      { transactor: createZeroTransactor(tx, context) },
      {
        id,
        workspaceId: context.workspaceId,
        ownerId: context.userId,
        type: 'runtime',
        visibility: requestedVisibilityOf(input.visibility),
        name,
        projectId: input.projectId ? projectId(textOf(input.projectId)) : null,
        repository: { fullName: repository, baseBranch },
      },
    ),
  )
  return { chatId: id }
}

const operatorTransactorOf = (tx: ServerTransaction, workspace: WorkspaceId) =>
  createZeroTransactor(tx, { workspaceId: workspace, userId: memberId(operatorJob) })

export const closeWorkspaceByOperatorIn = (tx: ServerTransaction, workspace: WorkspaceId) =>
  closeWorkspaceByOperator({ transactor: operatorTransactorOf(tx, workspace) }, { now: Date.now() })

export const suspendWorkspaceByOperatorIn = (tx: ServerTransaction, workspace: WorkspaceId) =>
  suspendWorkspaceByOperator({ transactor: operatorTransactorOf(tx, workspace) })

export const resumeWorkspaceByOperatorIn = (tx: ServerTransaction, workspace: WorkspaceId) =>
  resumeWorkspaceByOperator({ transactor: operatorTransactorOf(tx, workspace) })
