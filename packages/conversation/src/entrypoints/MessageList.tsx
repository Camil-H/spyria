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

const scrollIntoView = (element: HTMLElement | null) => element?.scrollIntoView({ block: 'end' })
const isSentByViewer = (item: ConversationItem | undefined) =>
  item?.type === 'message' && item.message.kind === 'member' && item.message.canEdit
const prefersReducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches
const keysScrollingUp = new Set(['ArrowUp', 'PageUp', 'Home'])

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
}: {
  conversation: Conversation
  items: readonly ConversationItem[]
  isComplete: boolean
  onLoadEarlier: (() => void) | undefined
  onStop: (() => Promise<unknown>) | undefined
  forkAction: ForkAction | undefined
  findTargetId?: string | null
}) => {
  const previousScrollTop = useRef(0)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const isFollowingNewest = useRef(true)
  const isScrollingUpByHand = useRef(false)
  const touchStartY = useRef(0)
  const knownScrollHeight = useRef(0)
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
  useEffect(() => {
    const scroller = scrollerRef.current
    const content = contentRef.current
    if (!scroller || !content) return
    const observer = new ResizeObserver(() => {
      knownScrollHeight.current = scroller.scrollHeight
      if (isFollowingNewest.current) scroller.scrollTop = scroller.scrollHeight
    })
    observer.observe(scroller)
    observer.observe(content)
    const handListeners = new AbortController()
    const options = { passive: true, signal: handListeners.signal }
    const noteScrollingUpByHand = (isScrollingUp: boolean) => {
      if (isScrollingUp) isScrollingUpByHand.current = true
    }
    scroller.addEventListener('wheel', (event) => noteScrollingUpByHand(event.deltaY < 0), options)
    scroller.addEventListener(
      'touchstart',
      (event) => {
        touchStartY.current = event.touches[0]?.clientY ?? 0
      },
      options,
    )
    scroller.addEventListener(
      'touchmove',
      (event) => noteScrollingUpByHand((event.touches[0]?.clientY ?? 0) > touchStartY.current),
      options,
    )
    scroller.addEventListener('keydown', (event) => noteScrollingUpByHand(keysScrollingUp.has(event.key)), options)
    scroller.addEventListener('pointerdown', (event) => noteScrollingUpByHand(event.target === scroller), options)
    return () => {
      observer.disconnect()
      handListeners.abort()
    }
  }, [])
  const renderedItems = useDeferredValue(items)
  const shownItems =
    renderedItems === items || renderedItems.length === 0
      ? items
      : items.slice(-(renderedItems.length + newItemsPaintedFirst))
  const followNewest = (element: HTMLElement | null) => {
    if (isFollowingNewest.current) scrollIntoView(element)
  }
  const goToNewest = () =>
    scrollerRef.current?.scrollTo({
      top: scrollerRef.current.scrollHeight,
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    })
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollerRef}
        className="min-h-0 flex-1 overflow-y-auto pr-3 scrollbar-thin"
        onScroll={({ currentTarget: scroller }) => {
          const { scrollTop, scrollHeight, clientHeight } = scroller
          if (scrollTop < previousScrollTop.current && scrollTop < earlierThresholdPixels) onLoadEarlier?.()
          previousScrollTop.current = scrollTop
          const isContentResized = scrollHeight !== knownScrollHeight.current
          knownScrollHeight.current = scrollHeight
          if (scrollHeight - scrollTop - clientHeight <= bottomSlackPixels) {
            isFollowingNewest.current = true
            isScrollingUpByHand.current = false
          } else if (isFollowingNewest.current && isContentResized && !isScrollingUpByHand.current) {
            scroller.scrollTop = scrollHeight
          } else {
            isFollowingNewest.current = false
          }
          setIsAwayFromNewest(!isFollowingNewest.current)
        }}
      >
        <div ref={contentRef}>
          {onLoadEarlier && (
            <button
              type="button"
              onClick={onLoadEarlier}
              className={`mx-auto mb-2 block rounded-full px-3 py-1 text-xs text-muted hover:bg-hover hover:text-ink ${focusRing}`}
            >
              Show earlier messages
            </button>
          )}
          {shownItems.length === 0 ? (
            isComplete && <p className="px-3 py-2 text-sm text-muted">No messages yet</p>
          ) : (
            <ol aria-label="Messages" className="flex flex-col gap-1">
              {shownItems.map((item, index) => {
                const ref =
                  index !== shownItems.length - 1 ? undefined : isSentByViewer(item) ? scrollIntoView : followNewest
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
          {conversation.isAgentWorking && (
            <div ref={followNewest} className="flex items-center gap-2 px-3 py-2 text-sm text-muted">
              <span
                role="status"
                aria-label={
                  isStopping
                    ? 'Stopping the agent'
                    : conversation.isSettingUp
                      ? 'Setting up the repository'
                      : 'Agent is working'
                }
                className="flex items-center gap-2"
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
                  className={`flex items-center gap-1.5 ${smallGhostButtonClass}`}
                >
                  {isStopping && <Spinner />}
                  {isStopping ? 'Stopping…' : 'Stop'}
                </button>
              )}
              <ErrorMessage message={stopFailure} />
            </div>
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
