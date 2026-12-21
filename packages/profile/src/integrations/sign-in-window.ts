import { SignInReplaced, SignInWindowBlocked, SignInWindowClosed } from '../domain/errors.ts'

const windowFeatures = 'popup,width=520,height=720'
const defaultClosedGraceMilliseconds = 1_500
const defaultLateCallbackMilliseconds = 15 * 60 * 1_000
const keepWaiting = () => {}
let replaceWaitingSignIn = keepWaiting

export const signInThroughWindow = async <Started extends { authorizeUrl: string }, Finished>(
  channelName: string,
  startSignIn: () => Promise<Started>,
  finishSignIn: (started: Started) => Promise<Finished>,
  {
    closedGraceMilliseconds = defaultClosedGraceMilliseconds,
    lateCallbackMilliseconds = defaultLateCallbackMilliseconds,
  } = {},
) => {
  replaceWaitingSignIn()
  const signInWindow = open('about:blank', channelName, windowFeatures)
  if (!signInWindow) throw new SignInWindowBlocked()
  const channel = new BroadcastChannel(channelName)
  const calledBack = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<never>()
  channel.addEventListener('message', () => calledBack.resolve(), { once: true })
  let closedTimer: ReturnType<typeof setTimeout> | undefined
  let lateCallbackTimer: ReturnType<typeof setTimeout> | undefined
  const stopListening = () => {
    clearTimeout(lateCallbackTimer)
    channel.close()
    if (replaceWaitingSignIn === replace) replaceWaitingSignIn = keepWaiting
  }
  const replace = () => {
    stopped.reject(new SignInReplaced())
    stopListening()
  }
  const finishOnLateCallback = (started: Started) => {
    lateCallbackTimer = setTimeout(stopListening, lateCallbackMilliseconds)
    calledBack.promise
      .then(() => {
        stopListening()
        return finishSignIn(started)
      })
      .catch(() => undefined)
  }
  const endIfClosed = () => {
    if (signInWindow.closed && closedTimer === undefined)
      closedTimer = setTimeout(() => stopped.reject(new SignInWindowClosed()), closedGraceMilliseconds)
  }
  replaceWaitingSignIn = replace
  addEventListener('focus', endIfClosed)
  let started: Started | undefined
  try {
    started = await startSignIn()
    signInWindow.location.href = started.authorizeUrl
    await Promise.race([calledBack.promise, stopped.promise])
  } catch (error) {
    if (!(error instanceof SignInReplaced)) signInWindow.close()
    if (error instanceof SignInWindowClosed && started) finishOnLateCallback(started)
    else stopListening()
    throw error
  } finally {
    clearTimeout(closedTimer)
    removeEventListener('focus', endIfClosed)
  }
  stopListening()
  return finishSignIn(started)
}
