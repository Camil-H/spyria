import type { ChatId, MemberId } from '@spyria/kernel'

export type BranchChoice = Readonly<{ workingBranch: string | null; startBranch: string | null }>

export type RuntimeChatStarter = {
  start(input: {
    id: ChatId
    sourceChatId: ChatId
    name: string
    ownerId: MemberId
    branch: BranchChoice
  }): Promise<void>
}
