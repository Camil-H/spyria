import type { ChatId, MemberId, MessageId } from '@spyria/kernel'
import { createCommandsContext } from '@spyria/ui'
import { createContext, type ReactNode, use } from 'react'
import type { AgentStream, ConversationCommands } from './commands.ts'
import type { QuestionAnswer } from './endpoints.ts'

const [CommandsProvider, useConversationCommands] = createCommandsContext<ConversationCommands>('ConversationProvider')
const [AgentStreamProvider, useAgentStream] = createCommandsContext<AgentStream>('ConversationProvider')

export { useAgentStream, useConversationCommands }

export const ConversationProvider = ({
  commands,
  agentStream,
  children,
}: {
  commands: ConversationCommands
  agentStream: AgentStream
  children: ReactNode
}) => (
  <CommandsProvider commands={commands}>
    <AgentStreamProvider commands={agentStream}>{children}</AgentStreamProvider>
  </CommandsProvider>
)

export const QuestionAnswererContext = createContext<{
  answer: (questionId: string, answer: QuestionAnswer) => Promise<number>
  mayAnswerAsPrompter: boolean
  viewerId: MemberId | null
  githubTools: readonly string[]
}>({ answer: async () => 0, mayAnswerAsPrompter: false, viewerId: null, githubTools: [] })

export const ContinueOnItsOwnContext = createContext<{
  latestLoopId: string | null
  switchTo: ((isOn: boolean) => Promise<unknown>) | undefined
}>({ latestLoopId: null, switchTo: undefined })

export const ToolsAwaitingApprovalContext = createContext<ReadonlySet<string>>(new Set())

export const MentionNamesContext = createContext<readonly string[]>([])

export const ChatNameContext = createContext('')

export const ChatMediaContext = createContext<{ chatId: string; isRuntime: boolean } | null>(null)

export const LoadedRemoteImagesContext = createContext<{
  sources: ReadonlySet<string>
  load: (source: string) => void
} | null>(null)

export const LinkedMessageContext = createContext<string | null>(null)

export const HistoryPeriodContext = createContext<number | null>(null)

export type NewVersion = Readonly<{ chatId: ChatId; file: File; replaces: string }>

const createNewVersionInbox = () => {
  let waiting: NewVersion[] = []
  const listeners = new Set<() => void>()
  return {
    send: (version: NewVersion) => {
      waiting = [...waiting, version]
      for (const listener of listeners) listener()
    },
    take: (chatId: ChatId) => {
      const taken = waiting.filter((version) => version.chatId === chatId)
      waiting = waiting.filter((version) => version.chatId !== chatId)
      return taken
    },
    listen: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export const NewVersionInboxContext = createContext(createNewVersionInbox())

export const useNewVersionSender = () => use(NewVersionInboxContext).send

export type ComposerQuote = Readonly<{ id: MessageId; authorName: string; body: string }>

export const QuoteContext = createContext<{
  quoteIn: (threadRootId: MessageId | null) => ComposerQuote | null
  setQuote: (threadRootId: MessageId | null, quote: ComposerQuote | null) => void
} | null>(null)

export const MemberProfileContext = createContext<{
  viewerId: MemberId | null
  openDirectChat: ((memberId: MemberId) => Promise<unknown>) | undefined
}>({ viewerId: null, openDirectChat: undefined })

export const DirectChatContext = createContext(false)
