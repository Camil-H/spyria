import { type ChatId, httpFailureMessageOf, refusalOf, type WorkspaceId } from '@spyria/kernel'
import { type Attachment, chatAttachmentsPathOf, isChatAttachmentPath } from '../domain/attachments.ts'
import { browserDownloadsPath } from '../domain/browser-tools.ts'
import type { GitAction, GitActionOutcome } from '../domain/git-actions.ts'
import type { PublishAction, PullRequestDraft } from '../domain/pull-requests.ts'
import { chatFileDownloadsPath } from '../domain/workspace-downloads.ts'
import type { WorkspaceRead, WorkspaceReading } from '../domain/workspace-reads.ts'

export const commandOutputPathOf = (chatId: string, stepId: string) => `/api/chats/${chatId}/steps/${stepId}/output`
export const chatRoutingPathOf = (chatId: string) => `/api/chats/${chatId}/routing`
export const chatQuestionPathOf = (chatId: string, questionId: string) => `/api/chats/${chatId}/questions/${questionId}`
export const chatWorkspacePathOf = (chatId: string, read: string) => `/api/chats/${chatId}/workspace/${read}`
export const chatPublishPathOf = (chatId: string, action: string) => `/api/chats/${chatId}/publish/${action}`
export const chatGitPathOf = (chatId: string, action: string) => `/api/chats/${chatId}/git/${action}`
export const chatGitHubToolsPathOf = (chatId: string) => `/api/chats/${chatId}/github-tools`

const refusalFrom = async (response: Response) =>
  refusalOf(response.status, (await response.json().catch(() => ({}))) as { error?: string; message?: string })

const storedWaitMilliseconds = 5000
const storedRetryMilliseconds = 100

type PostAsMember = (workspaceId: WorkspaceId, path: string, body?: BodyInit) => Promise<Response>
type GetAsMember = (workspaceId: WorkspaceId, path: string) => Promise<Response>
type SessionTokenOf = (workspaceId: WorkspaceId) => string
type ChatInput = { workspaceId: WorkspaceId; chatId: ChatId }

const downloadFrameMilliseconds = 60_000
const hiddenFieldOf = (name: string, value: string) => {
  const field = document.createElement('input')
  field.type = 'hidden'
  field.name = name
  field.value = value
  return field
}
const downloadFrameOf = (onRefused: (reason: string) => void) => {
  const frame = document.createElement('iframe')
  frame.name = `spyria-download-${crypto.randomUUID()}`
  frame.title = 'Download'
  frame.hidden = true
  frame.addEventListener('load', () => {
    if (frame.contentWindow?.location.href === 'about:blank') return
    onRefused(frame.contentDocument?.body?.textContent?.trim() || 'The download could not start')
    frame.remove()
  })
  document.body.append(frame)
  setTimeout(() => frame.remove(), downloadFrameMilliseconds)
  return frame
}

const submitDownload = (action: string, fields: Record<string, string>, onRefused: (reason: string) => void) => {
  const form = document.createElement('form')
  form.method = 'post'
  form.action = action
  form.target = downloadFrameOf(onRefused).name
  form.hidden = true
  form.append(...Object.entries(fields).map(([name, value]) => hiddenFieldOf(name, value)))
  document.body.append(form)
  form.submit()
  form.remove()
}

export const createHttpChatCommands = (
  postAsMember: PostAsMember,
  getAsMember: GetAsMember,
  sessionTokenOf: SessionTokenOf,
) => ({
  saveBrowserDownload: ({
    workspaceId,
    token,
    onRefused,
  }: {
    workspaceId: WorkspaceId
    token: string
    onRefused: (reason: string) => void
  }) => submitDownload(browserDownloadsPath, { token, session: sessionTokenOf(workspaceId) }, onRefused),
  downloadWorkspaceFiles: ({
    workspaceId,
    chatId,
    path,
    onRefused,
  }: ChatInput & { path: string; onRefused: (reason: string) => void }) =>
    submitDownload(chatFileDownloadsPath, { chatId, path, session: sessionTokenOf(workspaceId) }, onRefused),
  commandOutput: async ({ workspaceId, chatId, stepId }: ChatInput & { stepId: string }) => {
    const response = await getAsMember(workspaceId, commandOutputPathOf(chatId, stepId))
    if (!response.ok) throw await refusalFrom(response)
    return response.text()
  },
  chatRouting: async ({ workspaceId, chatId }: ChatInput) => {
    for (let waited = 0; ; waited += storedRetryMilliseconds) {
      const response = await getAsMember(workspaceId, chatRoutingPathOf(chatId))
      if (response.ok) return response.json()
      if (waited >= storedWaitMilliseconds) throw await refusalFrom(response)
      await new Promise((resolve) => setTimeout(resolve, storedRetryMilliseconds))
    }
  },
  answerQuestion: async ({
    workspaceId,
    chatId,
    questionId,
    answer,
  }: ChatInput & { questionId: string; answer: object }) =>
    (await postAsMember(workspaceId, chatQuestionPathOf(chatId, questionId), JSON.stringify(answer))).status,
  readWorkspace: async ({ workspaceId, chatId, read, path }: ChatInput & { read: WorkspaceRead; path: string }) => {
    const response = await getAsMember(
      workspaceId,
      `${chatWorkspacePathOf(chatId, read)}?${new URLSearchParams({ path })}`,
    )
    if (!response.ok) throw await refusalFrom(response)
    return (await response.json()) as WorkspaceReading
  },
  publishBranch: async ({
    workspaceId,
    chatId,
    action,
    draft,
  }: ChatInput & { action: PublishAction; draft: PullRequestDraft }) => {
    const response = await postAsMember(workspaceId, chatPublishPathOf(chatId, action), JSON.stringify(draft))
    const { text } = (await response.json().catch(() => ({}))) as { text?: string }
    return { isRefused: !response.ok, text: text ?? httpFailureMessageOf(response.status) }
  },
  githubToolsInChat: async ({ workspaceId, chatId }: ChatInput) => {
    const response = await getAsMember(workspaceId, chatGitHubToolsPathOf(chatId))
    if (!response.ok) throw await refusalFrom(response)
    return ((await response.json()) as { tools: string[] }).tools
  },
  runGitAction: async ({
    workspaceId,
    chatId,
    action,
    message,
  }: ChatInput & { action: GitAction; message: string }): Promise<GitActionOutcome> => {
    const response = await postAsMember(workspaceId, chatGitPathOf(chatId, action), JSON.stringify({ message }))
    const outcome = (await response.json().catch(() => ({}))) as Partial<GitActionOutcome>
    return { ...outcome, isRefused: !response.ok, text: outcome.text ?? httpFailureMessageOf(response.status) }
  },
  uploadAttachment: async ({ workspaceId, chatId, file }: ChatInput & { file: File }) => {
    const response = await postAsMember(
      workspaceId,
      `${chatAttachmentsPathOf(chatId)}?${new URLSearchParams({ name: file.name })}`,
      file,
    )
    const answer = (await response.json().catch(() => ({}))) as Attachment & { message?: string }
    if (!response.ok) throw refusalOf(response.status, answer)
    return answer
  },
  readMedia: async ({ workspaceId, path }: { workspaceId: WorkspaceId; path: string }) => {
    let response = await getAsMember(workspaceId, path)
    const mayNotBeStoredYet = isChatAttachmentPath(path)
    for (let waited = 0; mayNotBeStoredYet && response.status === 404 && waited < storedWaitMilliseconds; ) {
      await new Promise((resolve) => setTimeout(resolve, storedRetryMilliseconds))
      waited += storedRetryMilliseconds
      response = await getAsMember(workspaceId, path)
    }
    if (!response.ok) throw await refusalFrom(response)
    return response.blob()
  },
  wakeWorkspace: async ({ workspaceId, chatId }: ChatInput) => {
    const response = await postAsMember(workspaceId, chatWorkspacePathOf(chatId, 'wake'))
    if (!response.ok) throw await refusalFrom(response)
  },
})
