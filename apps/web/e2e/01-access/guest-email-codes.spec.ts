import { openPageAs, type WorkerStack } from '../stack'
import {
  continueWith,
  expect,
  mainOf,
  menuItemNamesOf,
  type Page,
  sidebarOf,
  ssoProviderIssuer,
  ssoServerUrl,
  ssoViteUrl,
  switcherOf,
  test,
} from './fixtures'

type CapturedMail = { subject: string; text: string; html: string }

const codeSentNotice = 'If this address was invited as a guest, a code is on its way. It is valid 10 minutes.'
const refusedCode = 'This code is not valid or has expired: ask for a new one.'

const guestAddress = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}@guest.test`

const enforceAcmeSsoWithVerifiedDomain = async (workerStack: WorkerStack) => {
  await workerStack.database.$client`
    insert into workspace_sso (workspace_id, preset, issuer, client_id, encrypted_client_secret, uses_instance_app, updated_at)
    values ('workspace-acme', 'oidc', ${ssoProviderIssuer}, 'spyria-sso', '', true, now())`
  await workerStack.database.$client`
    insert into domain_claims (workspace_id, domain, token, created_at, verified_at)
    values ('workspace-acme', 'example.com', ${crypto.randomUUID()}, now(), now())`
}

const inviteAsGuest = (workerStack: WorkerStack, email: string) =>
  workerStack.database.$client`
    insert into invitations (workspace_id, id, email, role, invited_by, created_at, expires_at)
    values ('workspace-acme', ${crypto.randomUUID()}, ${email}, 'external-guest', 'member-alice', now(), now() + interval '7 days')`

const mailsTo = async (email: string): Promise<CapturedMail[]> =>
  (await fetch(`${ssoServerUrl}/test/mails?${new URLSearchParams({ to: email })}`)).json()

const codeMailedTo = async (email: string, mailCount = 1) => {
  await expect.poll(async () => (await mailsTo(email)).length).toBe(mailCount)
  const [, first, second] = (await mailsTo(email)).at(-1)?.text.match(/(\d{4}) (\d{4})/) ?? []
  return `${first} ${second}`
}

const askForCode = async (page: Page, email: string) => {
  await continueWith(page, email)
  await page.getByRole('button', { name: 'Email me a code' }).click()
  await expect(page.getByText(codeSentNotice)).toBeVisible()
}

const codeFormOf = (page: Page) => page.getByRole('form', { name: 'Sign in with a code' })

const submitCode = async (page: Page, code: string) => {
  const answered = page.waitForResponse((response) => response.url().endsWith('/auth/email-code/verify'))
  await codeFormOf(page).getByRole('textbox', { name: 'Code' }).fill(code)
  await codeFormOf(page).getByRole('button', { name: 'Sign in', exact: true }).click()
  return (await answered).status()
}

const anotherCodeThan = (code: string) => `${code.slice(0, -1)}${(Number(code.at(-1)) + 1) % 10}`

test.describe('Guest email codes', () => {
  test.use({ baseURL: ssoViteUrl, signedInAs: null, runtimeHost: false, warmRuntimes: false })

  test('As an external guest without Google or Microsoft, invited to a workspace that enforces SSO with a verified domain, I ask for a code, type it, and reach only my chats', {
    tag: ['@spec-61'],
  }, async ({ page, workerStack }) => {
    await enforceAcmeSsoWithVerifiedDomain(workerStack)
    const gus = guestAddress('gus')
    await inviteAsGuest(workerStack, gus)
    await page.goto('/')

    await test.step('my address offers the sign-in of this Spyria and a code by email', async () => {
      await continueWith(page, gus)
      await expect(page.getByRole('button', { name: /^(Sign in with|Continue with) / })).toHaveText([
        'Continue with single sign-on',
        'Sign in with your organization',
      ])
      await expect(page.getByRole('button', { name: 'Email me a code' })).toBeVisible()
    })

    await test.step('the code I am sent signs me in to the workspace that invited me, typed with its space', async () => {
      await page.getByRole('button', { name: 'Email me a code' }).click()
      await expect(page.getByText(codeSentNotice)).toBeVisible()
      const code = await codeMailedTo(gus)
      const [mail] = await mailsTo(gus)
      expect(mail?.subject).toBe('Your Spyria sign-in code')
      expect(mail?.text).toContain('as a guest of Acme')
      expect(await submitCode(page, code)).toBe(200)
      await expect(switcherOf(page)).toContainText('Acme')
      expect(await menuItemNamesOf(page)).toEqual(['Acme', 'Log out of Acme'])
    })

    await test.step('I reach only the chats I am added to', async () => {
      await workerStack.database.$client`
        insert into chat_participants (workspace_id, chat_id, user_id, role_id)
        select 'workspace-acme', 'chat-invoice-bug', id, 'prompter' from users where email = ${gus}`
      await expect(sidebarOf(page)).toContainText('Invoice bug')
      await expect(sidebarOf(page)).not.toContainText('Welcome')
      await expect(sidebarOf(page)).not.toContainText('Onboarding')
    })
  })

  test('As someone not invited, I ask for a code: I am told the same as a guest, and no email is sent', {
    tag: ['@spec-61'],
  }, async ({ page, browser, workerStack }) => {
    await enforceAcmeSsoWithVerifiedDomain(workerStack)
    const stranger = guestAddress('stranger')
    const gus = guestAddress('gus')
    await inviteAsGuest(workerStack, gus)
    await page.goto('/')
    await askForCode(page, stranger)

    const guestPage = await openPageAs(browser, workerStack, null, ssoViteUrl)
    await askForCode(guestPage, gus)
    await codeMailedTo(gus)
    expect((await mainOf(page).innerText()).replace(stranger, 'ADDRESS')).toBe(
      (await mainOf(guestPage).innerText()).replace(gus, 'ADDRESS'),
    )
    expect(await mailsTo(stranger)).toEqual([])
    await guestPage.context().close()
  })

  test('As an external guest, a wrong code is refused, and after 5 wrong codes I must ask for a new one', {
    tag: ['@spec-61'],
  }, async ({ page, workerStack }) => {
    await enforceAcmeSsoWithVerifiedDomain(workerStack)
    const gus = guestAddress('gus')
    await inviteAsGuest(workerStack, gus)
    await page.goto('/')
    await askForCode(page, gus)
    const code = await codeMailedTo(gus)

    await test.step('a wrong code is refused', async () => {
      expect(await submitCode(page, anotherCodeThan(code))).toBe(401)
      await expect(page.getByText(refusedCode)).toBeVisible()
    })

    await test.step('after 5 wrong codes, even the right one is refused', async () => {
      for (let attempt = 2; attempt <= 5; attempt++) expect(await submitCode(page, anotherCodeThan(code))).toBe(401)
      expect(await submitCode(page, code)).toBe(401)
      await expect(page.getByText(refusedCode)).toBeVisible()
    })

    await test.step('a new code signs me in', async () => {
      await codeFormOf(page).getByRole('button', { name: 'Send a new code' }).click()
      expect(await submitCode(page, await codeMailedTo(gus, 2))).toBe(200)
      await expect(switcherOf(page)).toContainText('Acme')
    })
  })

  test("As a member at the workspace's domain, I am not offered a code: I am sent to the workspace's sign-in", {
    tag: ['@spec-61'],
  }, async ({ page, workerStack }) => {
    await enforceAcmeSsoWithVerifiedDomain(workerStack)
    await page.goto('/')
    const popupOpened = page.waitForEvent('popup')
    await continueWith(page, 'bob@example.com')
    const popup = await popupOpened
    await expect(popup).toHaveURL(new RegExp(`^${ssoProviderIssuer}/`))
    await expect(page.getByRole('button', { name: 'Email me a code' })).toHaveCount(0)
    await popup.close()
    expect(await mailsTo('bob@example.com')).toEqual([])
  })
})
