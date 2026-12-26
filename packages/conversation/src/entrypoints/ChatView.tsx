import { Provider } from '@radix-ui/react-tooltip'
import { useChatMessages, useIsWorkspaceLoaded, useQuery, useScoped } from '@spyria/db/react'
import { type ChatId, type MemberId, type MessageId, chatId as toChatId, type WorkspaceId } from '@spyria/kernel'
import { useSession } from '@spyria/session'
import {
  buttonClass,
  calloutClass,
  chatTypeIconOf,
  ErrorMessage,
  focusRing,
  IconButton,
  iconButtonClass,
  SegmentedChoice,
  useGuardedAction,
  useShortcut,
} from '@spyria/ui'
import { ArrowLeft, Folder, GitBranch, TextSearch } from 'lucide-react'
import { lazy, type ReactNode, Suspense, useEffect, useRef, useState } from 'react'
import { Link, Navigate, useLocation, useNavigate, useOutletContext, useParams, useSearchParams } from 'react-router'
import { isAnswerableBy } from '../domain/agent-status.ts'
import { ChatFrozen } from '../domain/errors.ts'
import { forkableBranchesOf, startBranchesOf } from '../domain/fork-branches.ts'
import { chatHistoryNoticeOf } from '../domain/history.ts'
import { runsOnNames, runsOnWaitingNoticeOf } from '../domain/session-routing.ts'
import { getConversation } from '../queries/get-conversation.ts'
import { getHistoryPeriodDays } from '../queries/get-history-period.ts'
import { getMentionableNames } from '../queries/get-mentionable-names.ts'
import { getOldestUnreadThreadReply } from '../queries/has-unread.ts'
import { ChatNotAvailable } from './ChatNotAvailable.tsx'
import { Composer } from './Composer.tsx'
import { ContextChip } from './ContextChip.tsx'
import type { QuestionAnswer } from './endpoints.ts'
import { FindBar } from './FindBar.tsx'
import { type ForkAction, ForkButton } from './ForkButton.tsx'
import { MessageList } from './MessageList.tsx'
import { linkedMessageParam } from './message-link.ts'
import {
  ChatMediaContext,
  ChatNameContext,
  type ComposerQuote,
  ContinueOnItsOwnContext,
  DirectChatContext,
  HistoryPeriodContext,
  LinkedMessageContext,
  LoadedRemoteImagesContext,
  MemberProfileContext,
  MentionNamesContext,
  QuestionAnswererContext,
  QuoteContext,
  ToolsAwaitingApprovalContext,
  useConversationCommands,
} from './providers.tsx'
import { RunsOnChip, SessionChip } from './SessionChip.tsx'
import { type FindRequest, findRequestKey, useFindInChat } from './useFindInChat.ts'
import { useLiveMessages, withLiveMessages } from './useLiveMessages.ts'

const DevLoopCard = lazy(() => import('./DevLoopCard.tsx'))

const frozenNotice = new ChatFrozen().message
const compactCommand = '/compact'
type FindState = Readonly<{ chatId: ChatId; text: string; messageId: MessageId | null; openings: number }>

const findRequestOf = (state: unknown) =>
  (state as Partial<Record<typeof findRequestKey, FindRequest>> | null)?.[findRequestKey]

const useFindState = (chatId: ChatId) => {
  const location = useLocation()
  const request = findRequestOf(location.state)
  const [find, setFind] = useState<FindState | null>(null)
  const [appliedLocationKey, setAppliedLocationKey] = useState<string | null>(null)
  if (request && appliedLocationKey !== location.key) {
    setAppliedLocationKey(location.key)
    setFind({ chatId, text: request.text, messageId: request.messageId, openings: (find?.openings ?? 0) + 1 })
  }
  const shown = find?.chatId === chatId ? find : null
  return {
    find: shown,
    open: () => setFind({ chatId, text: shown?.text ?? '', messageId: null, openings: (find?.openings ?? 0) + 1 }),
    changeText: (text: string) => setFind(shown && { ...shown, text, messageId: null }),
    close: () => setFind(null),
  }
}

const workspaceChipClass =
  'flex min-w-0 items-center gap-1.5 rounded-md border border-line bg-raised px-2 py-1 text-xs text-muted'

export const ChatView = ({
  headerActions,
  belowHeader,
  runtimeStatus,
  machineNotice,
  blockedNotice,
  budgetNotice,
  frozenActions,
  onDirectMessage,
}: {
  headerActions: ReactNode
  belowHeader: ReactNode
  runtimeStatus: (access: { canRetry: boolean; canManage: boolean; isAgentWorking: boolean }) => ReactNode
  machineNotice: ReactNode
  blockedNotice: ReactNode
  budgetNotice: ReactNode
  frozenActions: ReactNode
  onDirectMessage?: (memberId: MemberId) => Promise<unknown>
}) => {
  const workspaceId = useOutletContext<WorkspaceId>()
  const { memberId } = useSession()
  const chatId = toChatId(useParams().chatId ?? '')
  const [spyriaRuntime, setSpyriaRuntime] = useState<{ chatId: ChatId; isAvailable: boolean }>()
  const [loadedRemoteImages, setLoadedRemoteImages] = useState<{ chatId: ChatId; sources: ReadonlySet<string> }>()
  const [quoting, setQuoting] = useState<{ chatId: ChatId; threadRootId: MessageId | null; quote: ComposerQuote }>()
  const [githubTools, setGitHubTools] = useState<{ chatId: ChatId; tools: readonly string[] }>()
  const [openedChatId, setOpenedChatId] = useState<ChatId>()
  const conversation = useQuery(
    getConversation,
    workspaceId,
    chatId,
    memberId,
    spyriaRuntime?.chatId === chatId ? spyriaRuntime.isAvailable : undefined,
  )
  const historyPeriodDays = useQuery(getHistoryPeriodDays, workspaceId)
  const chatMessages = useChatMessages(workspaceId, chatId)
  const isWorkspaceLoaded = useIsWorkspaceLoaded(workspaceId)
  const findState = useFindState(chatId)
  const [messagesElement, setMessagesElement] = useState<HTMLElement | null>(null)
  const findTargetId = findState.find?.messageId ?? null
  const linkedMessageId = useSearchParams()[0].get(linkedMessageParam)
  const find = useFindInChat(messagesElement, findState.find?.text ?? '', findTargetId)
  useShortcut('f', 'Find in this chat', findState.open)
  const mentionNames = useQuery(getMentionableNames, workspaceId)
  const runsOnChoices =
    conversation?.runsOn === null || (chatMessages.isComplete && !chatMessages.hasEarlier)
      ? (conversation?.runsOnChoices ?? null)
      : null
  const commands = useConversationCommands()
  const navigate = useNavigate()
  const join = useGuardedAction()
  const isChoosingRunsOn = conversation?.type === 'runtime' && conversation.isOwner && conversation.runsOn === null
  useEffect(() => {
    if (isChoosingRunsOn)
      commands.chatRouting({ workspaceId, chatId }).then(
        ({ spyriaRuntimeAvailable }) => setSpyriaRuntime({ chatId, isAvailable: spyriaRuntimeAvailable }),
        () => setSpyriaRuntime({ chatId, isAvailable: true }),
      )
  }, [commands, workspaceId, chatId, isChoosingRunsOn])
  const mayUseGitHub = conversation?.repository != null && conversation.canPost
  useEffect(() => {
    if (mayUseGitHub)
      commands.githubToolsInChat({ workspaceId, chatId }).then(
        (tools) => setGitHubTools({ chatId, tools }),
        () => setGitHubTools({ chatId, tools: [] }),
      )
  }, [commands, workspaceId, chatId, mayUseGitHub])
  const isSharedRuntime = conversation?.type === 'runtime' && !conversation.localSession && conversation.isShared
  const ownPrompt = useScoped(workspaceId, 'chatOwnPrompt', isSharedRuntime ? { chatId } : null)
  const live = useLiveMessages(workspaceId, chatId, conversation?.messages ?? [])
  const isReadMarkerBehind = conversation?.isReadMarkerBehind === true
  useEffect(() => {
    if (isReadMarkerBehind) commands.markChatRead({ workspaceId, chatId })
  }, [commands, workspaceId, chatId, isReadMarkerBehind])
  const unreadThreadReplyId = useQuery(getOldestUnreadThreadReply, workspaceId, chatId, memberId)
  const isReadyToOpen = isWorkspaceLoaded && Boolean(conversation)
  const chatOpenedOnUnreadThread = useRef<ChatId | null>(null)
  useEffect(() => {
    if (!isReadyToOpen || chatOpenedOnUnreadThread.current === chatId) return
    chatOpenedOnUnreadThread.current = chatId
    if (unreadThreadReplyId && !linkedMessageId && !findTargetId)
      navigate(`?${new URLSearchParams({ [linkedMessageParam]: unreadThreadReplyId })}`, { replace: true })
  }, [isReadyToOpen, chatId, unreadThreadReplyId, linkedMessageId, findTargetId, navigate])
  const isShown = (id: string) =>
    live.messages.some((message) => message.id === id || message.thread?.replies.some((reply) => reply.id === id))
  const isTargetMissing = [findTargetId, linkedMessageId].some((id) => id !== null && !isShown(id))
  const loadEarlierTowardsTarget =
    isTargetMissing && chatMessages.isComplete && chatMessages.hasEarlier ? chatMessages.loadEarlier : undefined
  useEffect(() => loadEarlierTowardsTarget?.(), [loadEarlierTowardsTarget])
  const soleChoice =
    conversation?.isOwner && conversation.runsOn === null && runsOnChoices?.length === 1 ? runsOnChoices[0] : null
  useEffect(() => {
    if (soleChoice) commands.updateChatRouting({ workspaceId, chatId, runsOn: soleChoice })
  }, [commands, workspaceId, chatId, soleChoice])
  if (conversation && openedChatId !== chatId) setOpenedChatId(chatId)
  if (!conversation) {
    if (!isWorkspaceLoaded) return null
    return openedChatId === chatId ? (
      <Navigate to={`/w/${workspaceId}`} replace />
    ) : (
      <ChatNotAvailable workspaceId={workspaceId} />
    )
  }
  const isRunsOnOpen = conversation.type === 'runtime' && conversation.runsOn === null
  const mayPrompt =
    conversation.type === 'runtime' &&
    conversation.runsOn !== null &&
    (conversation.localSession ? conversation.isOwner : conversation.canPost && !conversation.needsLlmKey)
  const answerQuestion = (questionId: string, answer: QuestionAnswer) =>
    commands.answerQuestion({ workspaceId, chatId, questionId, answer })
  const { repository } = conversation
  const { baseBranch } = conversation
  const chatBranch = repository ? conversation.gitBranch : null
  const forkAction: ForkAction = {
    branch: chatBranch,
    baseBranch,
    listBranches: async () => {
      if (!repository) return { startBranches: [], workingBranches: [] }
      const [branches, repositories] = await Promise.all([
        commands.listBranches({ workspaceId, repository }),
        commands.listRepositories({ workspaceId }),
      ])
      return {
        startBranches: startBranchesOf(branches, { baseBranch, chatBranch }),
        workingBranches: forkableBranchesOf(branches, { repository, baseBranch, repositories }),
      }
    },
    fork: async (branch) =>
      navigate(`/w/${workspaceId}/chats/${await commands.forkChat({ workspaceId, sourceChatId: chatId, ...branch })}`),
  }
  const remoteImagesLoadedHere = loadedRemoteImages?.chatId === chatId ? loadedRemoteImages.sources : new Set<string>()
  const loadRemoteImage = (source: string) =>
    setLoadedRemoteImages((loaded) => ({
      chatId,
      sources: new Set([...(loaded?.chatId === chatId ? loaded.sources : []), source]),
    }))
  const isQuotingIn = (threadRootId: MessageId | null, current = quoting) =>
    current?.chatId === chatId && current.threadRootId === threadRootId
  const quotes = {
    quoteIn: (threadRootId: MessageId | null) => (quoting && isQuotingIn(threadRootId) ? quoting.quote : null),
    setQuote: (threadRootId: MessageId | null, quote: ComposerQuote | null) =>
      setQuoting((current) =>
        quote ? { chatId, threadRootId, quote } : isQuotingIn(threadRootId, current) ? undefined : current,
      ),
  }
  const continueOnItsOwn = {
    latestLoopId: conversation.latestDevLoopId,
    switchTo:
      conversation.isOwner && !conversation.isFrozen
        ? (isOn: boolean) => commands.switchContinueOnItsOwn({ workspaceId, chatId, isOn })
        : undefined,
  }
  const toolsAwaitingApproval = new Set(
    live.messages.flatMap(({ step }) =>
      step?.type === 'question' && step.approval ? [`${step.approval.tool} (${step.approval.server})`] : [],
    ),
  )
  const questionWaitingOnViewer = live.messages.findLast(
    ({ step }) => step?.type === 'question' && isAnswerableBy(step, { memberId, mayPrompt }),
  )
  const status = runtimeStatus({
    canRetry: conversation.canPost,
    canManage: conversation.canConfigure,
    isAgentWorking: conversation.isAgentWorking,
  })
  const branch = live.workspace?.branch ?? conversation.gitBranch
  const { Icon: ChatTypeIcon, label: chatTypeLabel } = chatTypeIconOf(
    conversation.type,
    conversation.isDirect ? 'direct' : undefined,
  )
  return (
    <div
      key={chatId}
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col gap-4 px-4 py-6 max-md:gap-3 max-md:px-3 max-md:pt-[max(0.75rem,env(safe-area-inset-top))] max-md:pb-[max(0.75rem,env(safe-area-inset-bottom))]"
    >
      <Provider delayDuration={300}>
        <header>
          <div className="flex items-center gap-x-3">
            <div className="flex min-w-0 max-w-1/2 shrink-0 items-center gap-2 max-md:max-w-none max-md:flex-1 max-md:shrink">
              <Link to={`/w/${workspaceId}`} aria-label="All chats" className={`${iconButtonClass} -ml-2 md:hidden`}>
                <ArrowLeft aria-hidden size={18} />
              </Link>
              <ChatTypeIcon aria-label={chatTypeLabel} role="img" size={20} className="shrink-0 text-muted" />
              <h1 className="truncate text-title">{conversation.title}</h1>
              {conversation.pullRequest && (
                <a
                  href={conversation.pullRequest.url}
                  target="_blank"
                  rel="noreferrer"
                  className={`shrink-0 rounded-full border border-line px-2 py-0.5 text-xs text-ink hover:bg-hover ${focusRing}`}
                >
                  PR #{conversation.pullRequest.number} · {conversation.pullRequest.state}
                </a>
              )}
            </div>
            <div className="ml-auto flex min-w-0 items-center gap-x-2 whitespace-nowrap">
              {conversation.type === 'runtime' && (
                <>
                  <span className="min-w-0 truncate text-sm text-muted max-md:hidden">
                    Agent acts as <strong className="font-semibold text-ink">{conversation.ownerName}</strong>
                  </span>
                  <ForkButton action={forkAction} isIcon />
                </>
              )}
              <IconButton label="Find in this chat" shortcut="f" icon={TextSearch} onClick={findState.open} />
              {headerActions}
            </div>
          </div>
          {conversation.origin && (
            <Link
              to={`/w/${workspaceId}/chats/${conversation.origin.chatId}`}
              className="mt-1 inline-block text-sm text-muted underline"
            >
              {conversation.origin.type === 'runtime'
                ? `Forked from ${conversation.origin.name}`
                : `Started from #${conversation.origin.name}`}
            </Link>
          )}
          {belowHeader}
        </header>
        {findState.find && (
          <FindBar
            key={findState.find.openings}
            text={findState.find.text}
            count={find.count}
            position={find.position}
            onTextChange={findState.changeText}
            onNext={find.next}
            onPrevious={find.previous}
            onSearchEarlier={chatMessages.isComplete && chatMessages.hasEarlier ? chatMessages.loadEarlier : undefined}
            onClose={findState.close}
          />
        )}
      </Provider>
      <QuestionAnswererContext
        value={{
          answer: answerQuestion,
          mayAnswerAsPrompter: mayPrompt,
          viewerId: memberId,
          githubTools: mayUseGitHub && githubTools?.chatId === chatId ? githubTools.tools : [],
        }}
      >
        <ContinueOnItsOwnContext value={continueOnItsOwn}>
          <ToolsAwaitingApprovalContext value={toolsAwaitingApproval}>
            <ChatMediaContext value={{ chatId, isRuntime: conversation.type === 'runtime' }}>
              <LoadedRemoteImagesContext value={{ sources: remoteImagesLoadedHere, load: loadRemoteImage }}>
                <LinkedMessageContext value={linkedMessageId}>
                  <QuoteContext value={quotes}>
                    <MentionNamesContext value={mentionNames}>
                      <ChatNameContext value={conversation.title}>
                        <div ref={setMessagesElement} className="flex min-h-0 flex-1 flex-col">
                          <HistoryPeriodContext value={historyPeriodDays}>
                            <MemberProfileContext value={{ viewerId: memberId, openDirectChat: onDirectMessage }}>
                              <DirectChatContext value={conversation.isDirect}>
                                <MessageList
                                  conversation={conversation}
                                  items={chatMessages.hasWindow ? withLiveMessages(conversation.items, live) : []}
                                  isComplete={chatMessages.isComplete}
                                  onLoadEarlier={
                                    chatMessages.isComplete && chatMessages.hasEarlier
                                      ? chatMessages.loadEarlier
                                      : undefined
                                  }
                                  onStop={
                                    conversation.canConfigure
                                      ? () => commands.stopAgent({ workspaceId, chatId })
                                      : undefined
                                  }
                                  forkAction={conversation.isOwner ? undefined : forkAction}
                                  findTargetId={findTargetId}
                                  historyNotice={chatHistoryNoticeOf({
                                    periodDays: historyPeriodDays,
                                    hasHiddenHistory: conversation.hasHiddenHistory,
                                    hasExpiredHistory: conversation.hasExpiredHistory,
                                  })}
                                />
                              </DirectChatContext>
                            </MemberProfileContext>
                          </HistoryPeriodContext>
                        </div>
                      </ChatNameContext>
                    </MentionNamesContext>
                  </QuoteContext>
                </LinkedMessageContext>
              </LoadedRemoteImagesContext>
            </ChatMediaContext>
          </ToolsAwaitingApprovalContext>
          {conversation.activeDevLoop && (
            <div className="max-h-64 shrink-0 overflow-y-auto">
              <Suspense>
                <DevLoopCard id={conversation.latestDevLoopId} step={conversation.activeDevLoop} />
              </Suspense>
            </div>
          )}
        </ContinueOnItsOwnContext>
      </QuestionAnswererContext>
      {isRunsOnOpen && runsOnChoices && runsOnChoices.length > 1 && (
        <fieldset aria-label="Runs on">
          <SegmentedChoice
            name="runs-on"
            options={runsOnChoices}
            labels={runsOnNames}
            value={null}
            onChange={(choice) => commands.updateChatRouting({ workspaceId, chatId, runsOn: choice })}
          />
        </fieldset>
      )}
      {conversation.isFrozen ? (
        <div className="flex flex-col items-center gap-2 text-sm">
          <p className="text-muted">{frozenNotice}</p>
          {frozenActions}
        </div>
      ) : conversation.canJoin ? (
        <div className="flex flex-col items-center gap-2">
          <button
            type="button"
            className={buttonClass}
            disabled={join.isPending}
            onClick={() => join.run(() => commands.joinChat({ workspaceId, chatId }))}
          >
            {conversation.type === 'channel' ? 'Join channel' : 'Join chat'}
          </button>
          <ErrorMessage message={join.errorMessage} />
        </div>
      ) : (
        <Composer
          workspaceId={workspaceId}
          chatId={chatId}
          quote={quotes.quoteIn(null)}
          onQuoteChange={(quote) => quotes.setQuote(null, quote)}
          isBlocked={isRunsOnOpen || !conversation.canPost || conversation.needsLlmKey}
          blockedNotice={
            isRunsOnOpen
              ? conversation.isOwner
                ? 'Choose where this chat runs to send'
                : runsOnWaitingNoticeOf(conversation.ownerName)
              : conversation.canPost
                ? blockedNotice
                : 'You can read this chat'
          }
          aboveBox={
            <>
              {questionWaitingOnViewer && (
                <Link
                  to={`?${new URLSearchParams({ [linkedMessageParam]: questionWaitingOnViewer.id })}`}
                  className={`${calloutClass} flex items-center justify-between gap-2 py-2 text-xs md:hidden ${focusRing}`}
                >
                  {questionWaitingOnViewer.step?.type === 'question' && questionWaitingOnViewer.step.kind === 'approval'
                    ? 'The agent asks for your approval'
                    : 'The agent is waiting for your answer'}
                  <span className="font-medium">Show</span>
                </Link>
              )}
              {conversation.type === 'runtime' && machineNotice}
              {conversation.type === 'runtime' && budgetNotice}
              {mayPrompt && isSharedRuntime && ownPrompt?.isComplete && ownPrompt.rows.length === 0 && (
                <p role="note" className="text-xs text-muted">
                  Your prompts here use your own tool connections, and everyone in this chat sees what they return.
                </p>
              )}
              {(live.workspace || branch !== null || conversation.repository !== null) && (
                <div className="flex min-w-0 gap-2">
                  {(live.workspace || conversation.repository !== null) && (
                    <span title={live.workspace?.cwd} className={workspaceChipClass}>
                      <Folder aria-label="Working directory" role="img" size={12} className="shrink-0" />
                      <span className="truncate">
                        {conversation.repository ?? live.workspace?.cwd.split('/').filter(Boolean).at(-1) ?? '/'}
                      </span>
                    </span>
                  )}
                  {branch !== null && (
                    <span className={workspaceChipClass}>
                      <GitBranch aria-label="Git branch" role="img" size={12} className="shrink-0" />
                      <span className="truncate">{branch}</span>
                    </span>
                  )}
                </div>
              )}
            </>
          }
          bottomBar={
            conversation.type === 'runtime' && (
              <>
                {conversation.runsOn !== null ? (
                  <RunsOnChip
                    workspaceId={workspaceId}
                    chatId={chatId}
                    runsOn={conversation.runsOn}
                    runsOnChoices={runsOnChoices}
                    status={status}
                  />
                ) : (
                  status
                )}
                <SessionChip
                  workspaceId={workspaceId}
                  chatId={chatId}
                  model={conversation.model}
                  reasoningEffort={conversation.reasoningEffort}
                  subagentPolicy={conversation.subagentPolicy}
                  harness={conversation.harness}
                  localSession={conversation.localSession}
                  isAgentWorking={conversation.isAgentWorking}
                  isOwner={conversation.isOwner}
                  canConfigure={conversation.canConfigure}
                  contextTokens={conversation.context?.tokens ?? null}
                />
                {conversation.context && (
                  <ContextChip
                    context={conversation.context}
                    compactAction={
                      mayPrompt
                        ? {
                            compact: () => commands.sendMessage({ workspaceId, chatId, text: compactCommand }),
                            isAgentWorking: conversation.isAgentWorking,
                          }
                        : undefined
                    }
                  />
                )}
              </>
            )
          }
        />
      )}
    </div>
  )
}
