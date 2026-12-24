import { type Browser, expect, type Page, test } from '../fixtures'

const countNavigations = (page: Page) => {
  const navigations = { count: 0 }
  page.on('request', (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigations.count += 1
  })
  return navigations
}

const failedStartupsIn = (page: Page) =>
  page.evaluate(() => sessionStorage.getItem('spyria.failed-startups')).catch(() => 'reloading')

type AuthMode = {
  isBeingSetUp: boolean
  canCreateWorkspace: boolean
  accountProviders: string[]
  instanceApps: string[]
}
type Provider = { id: string; kind: string; isWorkspaceSso: boolean }

const signedOutPageOf = async (
  browser: Browser,
  {
    isBeingSetUp = false,
    canCreateWorkspace = false,
    accountProviders = ['oidc'],
    instanceApps = [],
  }: Partial<AuthMode>,
  providers: Provider[] = [],
) => {
  const page = await browser.newPage({ reducedMotion: 'reduce' })
  await page.route('**/auth/sessions', (route) => route.fulfill({ json: { sessions: [] } }))
  await page.route('**/auth/mode**', (route) =>
    route.fulfill({
      json: { authMode: 'sso', isBeingSetUp, canCreateWorkspace, accountProviders, instanceApps },
    }),
  )
  await page.route('**/auth/providers**', (route) => route.fulfill({ json: { providers } }))
  await page.goto('/')
  return page
}

test.describe('Sign-in screens', () => {
  test('As a visitor whose email several providers sign in, I choose one by name, or use another address', {
    tag: ['@spec-37'],
  }, async ({ browser }) => {
    const page = await signedOutPageOf(browser, {}, [
      { id: 'google', kind: 'google', isWorkspaceSso: false },
      { id: 'workspace-0', kind: 'oidc', isWorkspaceSso: true },
      { id: 'workspace-1', kind: 'google', isWorkspaceSso: true },
      { id: 'workspace-2', kind: 'microsoft', isWorkspaceSso: true },
    ])
    await page.getByRole('textbox', { name: 'Email' }).fill('pat@example.com')
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByRole('button', { name: 'Sign in with Google' })).toBeVisible()
    await expect(page.getByRole('button', { name: /^Continue with/ })).toHaveText([
      "Continue with your organization's sign-in",
      "Continue with your organization's Google Workspace",
      "Continue with your organization's Microsoft Entra",
    ])
    await expect(page.getByText('pat@example.com', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Use another address' }).click()
    await expect(page.getByRole('textbox', { name: 'Email' })).toHaveValue('pat@example.com')
  })

  test('As a visitor whose email no provider signs in, I am told no workspace has invited it', {
    tag: ['@spec-37'],
  }, async ({ browser }) => {
    const page = await signedOutPageOf(browser, { accountProviders: [] })
    await page.getByRole('textbox', { name: 'Email' }).fill('pat@example.com')
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByText('No workspace has invited pat@example.com')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Continue' })).toBeEnabled()
  })

  test('As a visitor opening Spyria while its server cannot answer, I am told it is briefly unavailable and Spyria opens by itself once it is back', {
    tag: ['@spec-37'],
  }, async ({ browser }) => {
    const page = await browser.newPage({ reducedMotion: 'reduce' })
    let isServerDown = true
    await page.route('**/auth/sessions', (route) =>
      isServerDown
        ? route.fulfill({ status: 503, body: 'Service unavailable' })
        : route.fulfill({ json: { sessions: [] } }),
    )
    await page.route('**/auth/mode**', (route) =>
      route.fulfill({
        json: {
          authMode: 'sso',
          isBeingSetUp: false,
          canCreateWorkspace: false,
          accountProviders: [],
          instanceApps: [],
        },
      }),
    )
    const navigations = countNavigations(page)
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Spyria is briefly unavailable' })).toBeVisible()
    await expect(
      page.getByText('It is probably restarting. This page opens Spyria by itself as soon as it is back.'),
    ).toBeVisible()
    await expect.poll(() => failedStartupsIn(page), { timeout: 10_000 }).toBe('3')
    expect(navigations.count).toBe(3)

    isServerDown = false
    await expect(page.getByRole('heading', { name: 'Sign in to Spyria' })).toBeVisible()
    expect(await failedStartupsIn(page)).toBeNull()
  })

  test('As a visitor whose browser keeps no site data, opening Spyria while its server cannot answer, I am asked to try again and the page does not reload by itself', {
    tag: ['@spec-37'],
  }, async ({ browser }) => {
    const page = await browser.newPage({ reducedMotion: 'reduce' })
    await page.addInitScript(() =>
      Object.defineProperty(window, 'sessionStorage', {
        get: () => {
          throw new DOMException('Site data is blocked', 'SecurityError')
        },
      }),
    )
    await page.clock.install()
    await page.route('**/auth/sessions', (route) => route.fulfill({ status: 503, body: 'Service unavailable' }))
    let serverChecks = 0
    await page.route('**/health/live', (route) => {
      serverChecks++
      return route.fulfill({ json: { status: 'ok' } })
    })
    const navigations = countNavigations(page)
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Spyria is briefly unavailable' })).toBeVisible()
    await expect(page.getByText('It is probably restarting. Try again in a moment.')).toBeVisible()
    await page.clock.runFor(60_000)
    await expect(page.getByRole('heading', { name: 'Spyria is briefly unavailable' })).toBeVisible()
    expect([serverChecks, navigations.count]).toEqual([0, 1])
  })

  test('As a visitor whose opening of Spyria is refused, I am told why and Spyria does not keep asking', {
    tag: ['@spec-37'],
  }, async ({ browser }) => {
    const page = await browser.newPage({ reducedMotion: 'reduce' })
    await page.route('**/auth/sessions', (route) => route.fulfill({ json: { sessions: [] } }))
    let modeReads = 0
    await page.route('**/auth/mode**', (route) => {
      modeReads++
      return route.fulfill({ status: 429, body: 'Too many requests' })
    })
    await page.goto('/?setup=setup-token')
    await expect(page.getByRole('heading', { name: 'Spyria could not open' })).toBeVisible()
    await expect(page.getByText('Too many requests. Wait a minute, then try again.')).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Spyria is briefly unavailable' })).toHaveCount(0)
    await page.waitForTimeout(2500)
    expect(modeReads).toBe(1)
  })

  test("As the first person on an empty Spyria, I create the workspace with an account of this Spyria or switch to my organization's provider", {
    tag: ['@spec-53'],
  }, async ({ browser }) => {
    const page = await signedOutPageOf(browser, {
      isBeingSetUp: true,
      canCreateWorkspace: true,
      accountProviders: ['google', 'microsoft'],
    })
    await expect(page.getByRole('heading', { name: 'Create a workspace' })).toBeVisible()
    await expect(page.getByText('No workspace exists on this Spyria yet. You become its Admin.')).toBeVisible()
    const form = page.getByRole('form', { name: 'Create a workspace' })
    await expect(form.getByRole('textbox', { name: 'Workspace name' })).toBeVisible()
    await expect(form.getByRole('button', { name: /^Sign in with (Google|Microsoft)$/ })).toHaveText([
      'Sign in with Google',
      'Sign in with Microsoft',
    ])
    await expect(form.getByLabel('Provider')).toHaveCount(0)
    await form.getByRole('button', { name: "Use your organization's provider instead" }).click()
    await expect(form.getByLabel('Provider')).toBeVisible()
    await expect(form.getByRole('button', { name: 'Sign in with Google' })).toHaveCount(0)
    await form.getByRole('button', { name: 'Sign in with your own account instead' }).click()
    await expect(form.getByRole('button', { name: 'Sign in with Google' })).toBeVisible()
  })

  test("As the first person on a Spyria without accounts of its own, I create the workspace with my organization's provider, through the Google app of this Spyria or my own app", {
    tag: ['@spec-53'],
  }, async ({ browser }) => {
    const page = await signedOutPageOf(browser, {
      isBeingSetUp: true,
      canCreateWorkspace: true,
      accountProviders: [],
      instanceApps: ['google'],
    })
    const form = page.getByRole('form', { name: 'Create a workspace' })
    await expect(form).toContainText("Your organization's provider becomes the only way into this workspace.")
    await expect(form.getByLabel('Provider')).toHaveValue('google')
    await expect(form).toContainText('Members sign in through the Google app of this Spyria')
    await expect(form.getByLabel('Client id')).toHaveCount(0)
    await expect(form.getByRole('button', { name: 'Sign in with Google' })).toBeVisible()
    await expect(form.getByRole('button', { name: 'Sign in with your own account instead' })).toHaveCount(0)
    await form.getByRole('button', { name: 'Use your own app' }).click()
    await expect(form.getByLabel('Client id')).toBeVisible()
    await expect(form.getByLabel('Client secret')).toBeVisible()

    await test.step('without a client id or secret, Create and sign in opens no sign-in window and points at the empty field', async () => {
      await form.getByLabel('Workspace name').fill('Umbrella')
      const popups: unknown[] = []
      page.on('popup', (popup) => popups.push(popup))
      await form.getByRole('button', { name: 'Create and sign in' }).click()
      await expect(form.getByLabel('Client id')).toBeFocused()
      expect(
        await form.getByLabel('Client id').evaluate((field: HTMLInputElement) => field.validity.valueMissing),
      ).toBe(true)
      await form.getByLabel('Client id').fill('spyria')
      await form.getByRole('button', { name: 'Create and sign in' }).click()
      await expect(form.getByLabel('Client secret')).toBeFocused()
      expect(popups).toHaveLength(0)
    })
  })
})
