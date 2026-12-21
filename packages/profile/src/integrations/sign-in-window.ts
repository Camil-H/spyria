import { SignInReplaced, SignInWindowBlocked, SignInWindowClosed } from '../domain/errors.ts'
import { isCallbackOf, type SignInWindowWatch, stateOfAuthorizeUrl } from '../domain/sign-in-window.ts'

const windowFeatures = 'popup,width=520,height=720'
const defaultOutOfSightGraceMilliseconds = 1_500
const defaultAbandonedMilliseconds = 15 * 60 * 1_000
const keepWaiting = () => {}
let replaceWaitingSignIn = keepWaiting

export const signInThroughWindow = async <Started extends { authorizeUrl: string }>(
  channelName: string,
  startSignIn: () => Promise<Started>,
  { onWindowOutOfSight }: SignInWindowWatch = {},
  {
    outOfSightGraceMilliseconds = defaultOutOfSightGraceMilliseconds,
    abandonedMilliseconds = defaultAbandonedMilliseconds,
  } = {},
) => {
  replaceWaitingSignIn()
  const signInWindow = open('about:blank', channelName, windowFeatures)
  if (!signInWindow) throw new SignInWindowBlocked()
  const channel = new BroadcastChannel(channelName)
  const finished = Promise.withResolvers<void>()
  finished.promise.catch(keepWaiting)
  let expectedState: string | null | undefined
  channel.addEventListener('message', ({ data }: MessageEvent) => {
    if (expectedState !== undefined && isCallbackOf(expectedState, data)) finished.resolve()
  })
  let outOfSightTimer: ReturnType<typeof setTimeout> | undefined
  let abandonedTimer: ReturnType<typeof setTimeout> | undefined
  const endAsClosed = () => finished.reject(new SignInWindowClosed())
  const noticeWindowOutOfSight = () => {
    if (expectedState === undefined) return endAsClosed()
    onWindowOutOfSight?.()
    abandonedTimer = setTimeout(endAsClosed, abandonedMilliseconds)
  }
  const watchWindow = () => {
    if (signInWindow.closed && outOfSightTimer === undefined)
      outOfSightTimer = setTimeout(noticeWindowOutOfSight, outOfSightGraceMilliseconds)
  }
  let isReplaced = false
  const replace = () => {
    isReplaced = true
    finished.reject(new SignInReplaced())
  }
  replaceWaitingSignIn = replace
  addEventListener('focus', watchWindow)
  try {
    const started = await startSignIn()
    if (isReplaced) throw new SignInReplaced()
    expectedState = stateOfAuthorizeUrl(started.authorizeUrl)
    signInWindow.location.href = started.authorizeUrl
    await finished.promise
    return started
  } catch (error) {
    if (!(error instanceof SignInReplaced)) signInWindow.close()
    throw error
  } finally {
    clearTimeout(outOfSightTimer)
    clearTimeout(abandonedTimer)
    removeEventListener('focus', watchWindow)
    channel.close()
    if (replaceWaitingSignIn === replace) replaceWaitingSignIn = keepWaiting
  }
}
