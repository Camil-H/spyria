import type { MessageId } from '@spyria/kernel'
import { ErrorMessage, failureMessageOf, focusRing, Spinner, smallGhostButtonClass } from '@spyria/ui'
import { ArrowDown, ChevronRight } from 'lucide-react'
import { type Ref, use, useDeferredValue, useEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router'
import type { Conversation, ConversationItem } from '../queries/get-conversation.ts'
import type { ForkAction } from './ForkButton.tsx'
import { MessageItem } from './MessageItem.tsx'
import { holdsMessage, isFoldOpened, rememberFoldOpening } from './opened-folds.ts'
import { LinkedMessageContext } from './providers.tsx'

const isSentByViewer = (item: ConversationItem | undefined) =>
  item?.type === 'message' && item.message.kind === 'member' && item.message.canEdit
const prefersReducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches
const distanceToNewestOf = ({ scrollHeight, scrollTop, clientHeight }: HTMLElement) =>
  scrollHeight - scrollTop - clientHeight
const opensDisclosure = (target: EventTarget) =>
  target instanceof Element && target.closest('[aria-expanded="false"]:not([aria-haspopup])') !== null

const FoldedSteps = ({
  fold,
  targetMessageId,
  hasMenu,
  ref,
}: {
  fold: Extract<ConversationItem, { type: 'fold' }>
  targetMessageId: string | null
  hasMenu: boolean
  ref?: Ref<HTMLLIElement>
}) => {
  const targetOpening = `${useLocation().key}/${targetMessageId}`
  const [isExpanded, setIsExpanded] = useState(() => isFoldOpened(fold.id))
  const [openedForTarget, setOpenedForTarget] = useState<string | null>(null)
  if (targetMessageId && openedForTarget !== targetOpening && holdsMessage(fold, targetMessageId)) {
    setOpenedForTarget(targetOpening)
    setIsExpanded(true)
  }
  const toggleExpanded = () => {
    setIsExpanded(!isExpanded)
    rememberFoldOpening(fold.id, !isExpanded)
  }
  const toggle = (
    <button
      type="button"
      aria-expanded={isExpanded}
      onClick={toggleExpanded}
      className={`flex items-center gap-1.5 rounded-md text-sm text-muted hover:text-ink ${focusRing} aria-expanded:[&>svg]:rotate-90`}
    >
      <ChevronRight aria-hidden className="size-4 transition-transform" />
      {fold.label}
    </button>
  )
  return (
    <>
      {fold.leadIn ? (
        <MessageItem message={fold.leadIn} hasMenu={hasMenu} ref={ref}>
          {toggle}
        </MessageItem>
      ) : (
        <li ref={ref} className="rounded-md px-3 py-1 hover:bg-hover">
          {toggle}
        </li>
      )}
      {isExpanded &&
        fold.items.map((item) =>
          item.type === 'fold' ? (
            <FoldedSteps key={`fold-${item.id}`} fold={item} targetMessageId={targetMessageId} hasMenu={false} />
          ) : (
            <MessageItem key={item.message.id} message={item.message} hasMenu={false} />
          ),
        )}
    </>
  )
}

const earlierThresholdPixels = 400
const bottomSlackPixels = 48
const clampedPixels = 1
const newItemsPaintedFirst = 10
const stopGiveUpMilliseconds = 20_000

const useTurnStop = (activeTurnId: MessageId | null) => {
  const [attempt, setAttempt] = useState<{ turnId: MessageId; failure: string | null } | null>(null)
  const attemptOnActiveTurn = activeTurnId !== null && attempt?.turnId === activeTurnId ? attempt : null
  useEffect(() => {
    if (attempt === null || attempt.failure !== null) return
    const giveUp = setTimeout(() => setAttempt(null), stopGiveUpMilliseconds)
    return () => clearTimeout(giveUp)
  }, [attempt])
  const stop = async (stopAgent: () => Promise<unknown>) => {
    if (activeTurnId === null) return
    setAttempt({ turnId: activeTurnId, failure: null })
    try {
      await stopAgent()
    } catch (error) {
      setAttempt({ turnId: activeTurnId, failure: failureMessageOf(error) })
    }
  }
  return {
    isStopping: attemptOnActiveTurn !== null && attemptOnActiveTurn.failure === null,
    stopFailure: attemptOnActiveTurn?.failure ?? null,
    stop,
  }
}

export const MessageList = ({
  conversation,
  items,
  isComplete,
  onLoadEarlier,
  onStop,
  forkAction,
  findTargetId = null,
  historyNotice = null,
}: {
  conversation: Conversation
  items: readonly ConversationItem[]
  isComplete: boolean
  onLoadEarlier: (() => void) | undefined
  onStop: (() => Promise<unknown>) | undefined
  forkAction: ForkAction | undefined
  findTargetId?: string | null
  historyNotice?: string | null
}) => {
  const previousScrollTop = useRef(0)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const isFollowingNewest = useRef(true)
  const [isAwayFromNewest, setIsAwayFromNewest] = useState(false)
  const { isStopping, stopFailure, stop } = useTurnStop(conversation.activeTurnId)
  const linkedMessageId = use(LinkedMessageContext)
  const linkOpening = `${useLocation().key}/${linkedMessageId}`
  const scrolledForLinkOpening = useRef<string | null>(null)
  useEffect(() => {
    if (!linkedMessageId || scrolledForLinkOpening.current === linkOpening) return
    const linked = scrollerRef.current?.querySelector(`[data-message-id="${CSS.escape(linkedMessageId)}"]`)
    if (!linked) return
    scrolledForLinkOpening.current = linkOpening
    isFollowingNewest.current = false
    linked.scrollIntoView({ block: 'center' })
  })
  const pinToNewest = (scroller: HTMLElement) => {
    scroller.scrollTop = scroller.scrollHeight
    previousScrollTop.current = scroller.scrollTop
  }
  const keepNewestInView = () => {
    const scroller = scrollerRef.current
    if (!scroller) return
    if (isFollowingNewest.current) pinToNewest(scroller)
    else setIsAwayFromNewest(distanceToNewestOf(scroller) > bottomSlackPixels)
  }
  const followSizeOf = (element: HTMLElement | null) => {
    if (!element) return
    const observer = new ResizeObserver(keepNewestInView)
    observer.observe(element)
    return () => observer.disconnect()
  }
  const observeScroller = (scroller: HTMLDivElement | null) => {
    scrollerRef.current = scroller
    return followSizeOf(scroller)
  }
  const renderedItems = useDeferredValue(items)
  const shownItems =
    renderedItems === items || renderedItems.length === 0
      ? items
      : items.slice(-(renderedItems.length + newItemsPaintedFirst))
  const scrollToNewest = (element: HTMLElement | null) => {
    const scroller = scrollerRef.current
    if (!element || !scroller) return
    isFollowingNewest.current = true
    pinToNewest(scroller)
  }
  const goToNewest = () =>
    scrollerRef.current?.scrollTo({
      top: scrollerRef.current.scrollHeight,
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    })
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={observeScroller}
        className="min-h-0 flex-1 overflow-y-auto pr-3 scrollbar-thin"
        onClickCapture={({ target }) => {
          if (opensDisclosure(target)) isFollowingNewest.current = false
        }}
        onScroll={({ currentTarget: scroller }) => {
          const isScrolledUp = scroller.scrollTop < previousScrollTop.current
          if (isScrolledUp && scroller.scrollTop < earlierThresholdPixels) onLoadEarlier?.()
          previousScrollTop.current = scroller.scrollTop
          const distanceToNewest = distanceToNewestOf(scroller)
          if (isScrolledUp && distanceToNewest > clampedPixels) isFollowingNewest.current = false
          else if (distanceToNewest <= bottomSlackPixels) isFollowingNewest.current = true
          setIsAwayFromNewest(!isFollowingNewest.current && distanceToNewest > bottomSlackPixels)
        }}
      >
        {onLoadEarlier && (
          <button
            type="button"
            onClick={onLoadEarlier}
            className={`mx-auto mb-2 block rounded-full px-3 py-1 text-xs text-muted hover:bg-hover hover:text-ink ${focusRing}`}
          >
            Show earlier messages
          </button>
        )}
        {historyNotice && isComplete && !onLoadEarlier && (
          <p className="px-3 py-2 text-center text-xs text-muted">{historyNotice}</p>
        )}
        {shownItems.length === 0 ? (
          isComplete && !historyNotice && <p className="px-3 py-2 text-sm text-muted">No messages yet</p>
        ) : (
          <ol ref={followSizeOf} aria-label="Messages" className="flex flex-col gap-1">
            {shownItems.map((item, index) => {
              const ref = index === shownItems.length - 1 && isSentByViewer(item) ? scrollToNewest : undefined
              return item.type === 'fold' ? (
                <FoldedSteps
                  key={`fold-${item.id}`}
                  fold={item}
                  targetMessageId={linkedMessageId ?? findTargetId}
                  hasMenu
                  ref={ref}
                />
              ) : (
                <MessageItem
                  key={item.message.id}
                  message={item.message}
                  hasMenu={!item.message.isStreamed}
                  isChannel={conversation.type === 'channel'}
                  forkAction={forkAction}
                  ref={ref}
                />
              )
            })}
          </ol>
        )}
        <div className="flex h-10.5 items-center gap-2 px-3 text-sm text-muted">
          {conversation.isAgentWorking && (
            <>
              <span
                role="status"
                aria-label={
                  isStopping
                    ? 'Stopping the agent'
                    : conversation.isSettingUp
                      ? 'Setting up the repository'
                      : 'Agent is working'
                }
                className="flex shrink-0 items-center gap-2 whitespace-nowrap"
              >
                <span aria-hidden className="size-2 animate-pulse rounded-full bg-accent" />
                {isStopping
                  ? 'Stopping the agent…'
                  : conversation.isSettingUp
                    ? 'Setting up the repository…'
                    : 'Agent is working…'}
              </span>
              {conversation.activeTurnId !== null && onStop && (
                <button
                  type="button"
                  onClick={() => stop(onStop)}
                  disabled={isStopping}
                  className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap ${smallGhostButtonClass}`}
                >
                  {isStopping && <Spinner />}
                  {isStopping ? 'Stopping…' : 'Stop'}
                </button>
              )}
              <div title={stopFailure ?? undefined} className="min-w-0 [&>p]:truncate">
                <ErrorMessage message={stopFailure} />
              </div>
            </>
          )}
        </div>
      </div>
      {isAwayFromNewest && (
        <button
          type="button"
          onClick={goToNewest}
          className={`absolute bottom-2 left-1/2 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-line bg-raised px-3 py-1 text-xs text-ink shadow-md hover:bg-hover ${focusRing}`}
        >
          <ArrowDown aria-hidden size={14} />
          Go to last message
        </button>
      )}
    </div>
  )
}
