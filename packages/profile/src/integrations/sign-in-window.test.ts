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
const callBack = (state: string | null = null) => {
  const callbackPage = new BroadcastChannel(channelName)
  callbackPage.postMessage({ state, connected: true })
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
const quickly = { outOfSightGraceMilliseconds: 10, abandonedMilliseconds: 60_000 }
const outOfSightOnReturn = (signInWindow: ReturnType<typeof fakeWindow>) => {
  signInWindow.closed = true
  dispatchEvent(new Event('focus'))
}
const watchingWindow = () => {
  const watch = { timesOutOfSight: 0, onWindowOutOfSight: () => {} }
  watch.onWindowOutOfSight = () => {
    watch.timesOutOfSight += 1
  }
  return watch
}

test('a blocked sign-in window is refused with what to do, and the app never leaves its page', async () => {
  opening(null)
  let isStarted = false
  const refusal = await rejectionOf(
    signInThroughWindow(channelName, async () => {
      isStarted = true
      return { authorizeUrl }
    }),
  )
  expect(refusal).toBeInstanceOf(SignInWindowBlocked)
  expect(refusal.message).toBe('Your browser blocked the sign-in window. Allow pop-ups for Spyria, then try again.')
  expect(isStarted).toBe(false)
})

test('the window goes to the provider and the sign-in ends once its callback page says so', async () => {
  const signInWindow = fakeWindow()
  expect(opening(signInWindow)).toEqual([])
  const signingIn = signInThroughWindow(channelName, async () => ({ authorizeUrl, connectionId: 'c1' }))
  await settled()
  expect(signInWindow.location.href).toBe(authorizeUrl)
  callBack()
  expect(await signingIn).toEqual({ authorizeUrl, connectionId: 'c1' })
})

test('a window closed before it reached the provider ends the wait once the member is back', async () => {
  const signInWindow = fakeWindow()
  opening(signInWindow)
  const serverAnswer = Promise.withResolvers<{ authorizeUrl: string }>()
  const closing = signInThroughWindow(channelName, () => serverAnswer.promise, {}, quickly)
  outOfSightOnReturn(signInWindow)
  await settled()
  serverAnswer.resolve({ authorizeUrl })
  const refusal = await rejectionOf(closing)
  expect(refusal).toBeInstanceOf(SignInWindowClosed)
  expect(refusal.message).toBe('The sign-in window was closed before the sign-in finished. Try again.')
})

test('a window out of sight at the provider, as Stripe makes it, tells the member and keeps waiting for its callback', async () => {
  const signInWindow = fakeWindow()
  opening(signInWindow)
  const watch = watchingWindow()
  const signingIn = signInThroughWindow(channelName, async () => ({ authorizeUrl, connectionId: 'c1' }), watch, quickly)
  await settled()
  outOfSightOnReturn(signInWindow)
  await settled()
  dispatchEvent(new Event('focus'))
  await settled()
  expect(watch.timesOutOfSight).toBe(1)
  callBack()
  expect(await signingIn).toEqual({ authorizeUrl, connectionId: 'c1' })
})

test('a callback that speaks as the window goes out of sight finishes without telling the member anything', async () => {
  const signInWindow = fakeWindow()
  opening(signInWindow)
  const watch = watchingWindow()
  const signingIn = signInThroughWindow(channelName, async () => ({ authorizeUrl }), watch, {
    ...quickly,
    outOfSightGraceMilliseconds: 50,
  })
  await settled()
  outOfSightOnReturn(signInWindow)
  callBack()
  expect(await signingIn).toEqual({ authorizeUrl })
  await new Promise((resolve) => setTimeout(resolve, 60))
  expect(watch.timesOutOfSight).toBe(0)
})

test('a window out of sight that never calls back ends as closed once the sign-in is abandoned', async () => {
  const signInWindow = fakeWindow()
  opening(signInWindow)
  const signingIn = signInThroughWindow(channelName, async () => ({ authorizeUrl }), watchingWindow(), {
    outOfSightGraceMilliseconds: 5,
    abandonedMilliseconds: 10,
  })
  await settled()
  outOfSightOnReturn(signInWindow)
  expect(await rejectionOf(signingIn)).toBeInstanceOf(SignInWindowClosed)
})

test('only the callback of its own sign-in ends the wait, so another tab finishing its sign-in changes nothing here', async () => {
  const signInWindow = fakeWindow()
  opening(signInWindow)
  let isFinished = false
  const signingIn = signInThroughWindow(channelName, async () => ({ authorizeUrl: `${authorizeUrl}?state=mine` })).then(
    (started) => {
      isFinished = true
      return started
    },
  )
  await settled()
  callBack('another-tab')
  callBack(null)
  await settled()
  expect(isFinished).toBe(false)
  callBack('mine')
  expect(await signingIn).toEqual({ authorizeUrl: `${authorizeUrl}?state=mine` })
})

test('a sign-in started again replaces the one waiting, without closing the window both share', async () => {
  const signInWindow = fakeWindow()
  opening(signInWindow)
  const first = signInThroughWindow(channelName, async () => ({ authorizeUrl: `${authorizeUrl}?first` }))
  await settled()
  const second = signInThroughWindow(channelName, async () => ({ authorizeUrl: `${authorizeUrl}?second` }))
  expect(await rejectionOf(first)).toBeInstanceOf(SignInReplaced)
  expect(signInWindow.closed).toBe(false)
  await settled()
  expect(signInWindow.location.href).toBe(`${authorizeUrl}?second`)
  callBack()
  expect(await second).toEqual({ authorizeUrl: `${authorizeUrl}?second` })
})

test('a sign-in replaced while the server still answers it never takes the shared window to its provider', async () => {
  const signInWindow = fakeWindow()
  opening(signInWindow)
  const firstAnswer = Promise.withResolvers<{ authorizeUrl: string }>()
  const first = signInThroughWindow(channelName, () => firstAnswer.promise)
  const second = signInThroughWindow(channelName, async () => ({ authorizeUrl: `${authorizeUrl}?second` }))
  await settled()
  firstAnswer.resolve({ authorizeUrl: `${authorizeUrl}?first` })
  expect(await rejectionOf(first)).toBeInstanceOf(SignInReplaced)
  expect(signInWindow.location.href).toBe(`${authorizeUrl}?second`)
  callBack()
  expect(await second).toEqual({ authorizeUrl: `${authorizeUrl}?second` })
})

test('a sign-in the server refuses closes its window and passes the refusal on', async () => {
  const signInWindow = fakeWindow()
  opening(signInWindow)
  const refusal = new Error('refused')
  expect(
    await rejectionOf(
      signInThroughWindow(channelName, async () => {
        throw refusal
      }),
    ),
  ).toBe(refusal)
  expect(signInWindow.closed).toBe(true)
})
