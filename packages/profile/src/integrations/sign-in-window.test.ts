import { afterEach, expect, test } from 'bun:test'
import { SignInReplaced, SignInWindowBlocked, SignInWindowClosed } from '../domain/errors.ts'
import { signInThroughWindow } from './sign-in-window.ts'

const channelName = 'spyria-sign-in-window-test'
const authorizeUrl = 'https://provider.test/authorize'
const realOpen = globalThis.open
afterEach(() => {
  globalThis.open = realOpen
})

const fakeWindow = () => {
  const signInWindow = { closed: false, location: { href: 'about:blank' }, close: () => {} }
  signInWindow.close = () => {
    signInWindow.closed = true
  }
  return signInWindow
}
const opening = (signInWindow: ReturnType<typeof fakeWindow> | null) => {
  const opened: string[] = []
  globalThis.open = ((url: string) => {
    opened.push(url)
    return signInWindow
  }) as typeof open
  return opened
}
const finishSignIn = () => {
  const callbackPage = new BroadcastChannel(channelName)
  callbackPage.postMessage({ connected: true })
  callbackPage.close()
}
const rejectionOf = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    return error as Error
  }
  throw new Error('The promise was expected to reject')
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 20))
const quickly = { closedGraceMilliseconds: 10, lateCallbackMilliseconds: 50 }
const finishing = () => {
  const finished: unknown[] = []
  const finish = async <Started>(started: Started) => {
    finished.push(started)
    return { finished: started }
  }
  return { finished, finish }
}
const closedOnReturn = (signInWindow: ReturnType<typeof fakeWindow>) => {
  signInWindow.closed = true
  dispatchEvent(new Event('focus'))
}

test('a blocked sign-in window is refused with what to do, and the app never leaves its page', async () => {
  opening(null)
  let isStarted = false
  const { finished, finish } = finishing()
  const refusal = await rejectionOf(
    signInThroughWindow(
      channelName,
      async () => {
        isStarted = true
        return { authorizeUrl }
      },
      finish,
    ),
  )
  expect(refusal).toBeInstanceOf(SignInWindowBlocked)
  expect(refusal.message).toBe('Your browser blocked the sign-in window. Allow pop-ups for Spyria, then try again.')
  expect(isStarted).toBe(false)
  expect(finished).toEqual([])
})

test('the window goes to the provider and the sign-in finishes once its callback page says so', async () => {
  const signInWindow = fakeWindow()
  expect(opening(signInWindow)).toEqual([])
  const { finished, finish } = finishing()
  const signingIn = signInThroughWindow(channelName, async () => ({ authorizeUrl, connectionId: 'c1' }), finish)
  await settled()
  expect(signInWindow.location.href).toBe(authorizeUrl)
  expect(finished).toEqual([])
  finishSignIn()
  expect(await signingIn).toEqual({ finished: { authorizeUrl, connectionId: 'c1' } })
  expect(finished).toHaveLength(1)
})

test('a window closed before the sign-in finished ends the wait once the member is back, after the callback had time to speak', async () => {
  const signInWindow = fakeWindow()
  opening(signInWindow)
  const { finish } = finishing()
  const stillOpen = signInThroughWindow(channelName, async () => ({ authorizeUrl }), finish, quickly)
  await settled()
  dispatchEvent(new Event('focus'))
  await settled()
  finishSignIn()
  expect(await stillOpen).toEqual({ finished: { authorizeUrl } })

  const closing = signInThroughWindow(channelName, async () => ({ authorizeUrl }), finish, quickly)
  await settled()
  closedOnReturn(signInWindow)
  const refusal = await rejectionOf(closing)
  expect(refusal).toBeInstanceOf(SignInWindowClosed)
  expect(refusal.message).toBe(
    "The sign-in window was closed, or the provider took it out of Spyria's reach. If it is still open, finish signing in there; otherwise try again.",
  )
})

test('a callback that speaks as the window closes still counts as finished', async () => {
  const signInWindow = fakeWindow()
  opening(signInWindow)
  const { finish } = finishing()
  const signingIn = signInThroughWindow(channelName, async () => ({ authorizeUrl }), finish, {
    ...quickly,
    closedGraceMilliseconds: 50,
  })
  await settled()
  closedOnReturn(signInWindow)
  finishSignIn()
  expect(await signingIn).toEqual({ finished: { authorizeUrl } })
})

test('a window the provider took out of reach, as Stripe does, still finishes the sign-in when its callback speaks after the wait ended', async () => {
  const signInWindow = fakeWindow()
  opening(signInWindow)
  const { finished, finish } = finishing()
  const signingIn = signInThroughWindow(
    channelName,
    async () => ({ authorizeUrl, connectionId: 'c1' }),
    finish,
    quickly,
  )
  await settled()
  closedOnReturn(signInWindow)
  expect(await rejectionOf(signingIn)).toBeInstanceOf(SignInWindowClosed)
  expect(finished).toEqual([])
  finishSignIn()
  await settled()
  expect(finished).toEqual([{ authorizeUrl, connectionId: 'c1' }])
})

test('a callback that speaks long after the window closed, or after another sign-in started, finishes nothing', async () => {
  const signInWindow = fakeWindow()
  opening(signInWindow)
  const { finished, finish } = finishing()
  const expired = signInThroughWindow(channelName, async () => ({ authorizeUrl }), finish, quickly)
  await settled()
  closedOnReturn(signInWindow)
  expect(await rejectionOf(expired)).toBeInstanceOf(SignInWindowClosed)
  await new Promise((resolve) => setTimeout(resolve, quickly.lateCallbackMilliseconds * 2))
  finishSignIn()
  await settled()
  expect(finished).toEqual([])

  signInWindow.closed = false
  const closed = signInThroughWindow(
    channelName,
    async () => ({ authorizeUrl: `${authorizeUrl}?closed` }),
    finish,
    quickly,
  )
  await settled()
  closedOnReturn(signInWindow)
  expect(await rejectionOf(closed)).toBeInstanceOf(SignInWindowClosed)
  signInWindow.closed = false
  const next = signInThroughWindow(channelName, async () => ({ authorizeUrl: `${authorizeUrl}?next` }), finish, quickly)
  await settled()
  finishSignIn()
  expect(await next).toEqual({ finished: { authorizeUrl: `${authorizeUrl}?next` } })
  await settled()
  expect(finished).toEqual([{ authorizeUrl: `${authorizeUrl}?next` }])
})

test('a sign-in started again replaces the one waiting, without closing the window both share', async () => {
  const signInWindow = fakeWindow()
  opening(signInWindow)
  const { finished, finish } = finishing()
  const first = signInThroughWindow(channelName, async () => ({ authorizeUrl: `${authorizeUrl}?first` }), finish)
  await settled()
  const second = signInThroughWindow(channelName, async () => ({ authorizeUrl: `${authorizeUrl}?second` }), finish)
  expect(await rejectionOf(first)).toBeInstanceOf(SignInReplaced)
  expect(signInWindow.closed).toBe(false)
  await settled()
  expect(signInWindow.location.href).toBe(`${authorizeUrl}?second`)
  finishSignIn()
  expect(await second).toEqual({ finished: { authorizeUrl: `${authorizeUrl}?second` } })
  expect(finished).toEqual([{ authorizeUrl: `${authorizeUrl}?second` }])
})

test('a sign-in the server refuses closes its window and passes the refusal on', async () => {
  const signInWindow = fakeWindow()
  opening(signInWindow)
  const refusal = new Error('refused')
  const { finished, finish } = finishing()
  expect(
    await rejectionOf(
      signInThroughWindow(
        channelName,
        async () => {
          throw refusal
        },
        finish,
      ),
    ),
  ).toBe(refusal)
  expect(signInWindow.closed).toBe(true)
  expect(finished).toEqual([])
})
