import { createHash, createHmac } from 'node:crypto'
import { openPageAs, type WorkerStack } from '../stack'
import { e2eSetupToken, e2eTokenSecret } from '../stack-ports'
import {
  type Browser,
  continueWith,
  creationFormOf,
  expect,
  type Locator,
  logInAtProvider,
  mainOf,
  membersSectionOf,
  menuItemNamesOf,
  openMenu,
  openSettings,
  type Page,
  ssoProviderIssuer,
  ssoServerUrl,
  ssoViteUrl,
  switcherOf,
  test,
} from './fixtures'

const providerClientId = 'spyria-sso'
const providerClientSecret = 'spyria-sso-e2e-secret'
const unreachableIssuer = 'http://localhost:9/nothing'
const discoveryFailure = /^The discovery of http:\/\/localhost:9\/nothing failed: check that the issuer is right/
const accountSignInLabel = 'Continue with single sign-on'
const organizationSignInLabel = "Continue with your organization's sign-in"
const notEnforcedText = 'Members sign in with their own account, through the sign-in of this Spyria.'
const enforcedText = "This workspace enforces SSO: only your organization's provider opens it"
const noWorkspaceText =
  'You are signed in, but no workspace of yours opens with this account: ask an Admin to invite this address.'
const workspaceLinkOf = (expiresAtSeconds = Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60) => {
  const id = crypto.randomUUID()
  const key = createHash('sha512').update(`${e2eTokenSecret}:workspace-link`).digest('hex')
  const signature = createHmac('sha384', key).update(`workspace-link.${id}.${expiresAtSeconds}`).digest('base64url')
  return `${id}.${expiresAtSeconds}.${signature}`
}

const signInSectionOf = (page: Page) => mainOf(page).getByRole('region', { name: 'Sign-in' })
const providerFormOf = (page: Page) => signInSectionOf(page).getByRole('form', { name: 'SSO provider' })

const fillProvider = async (scope: Locator, issuer: string) => {
  await scope.getByLabel('Provider').selectOption('oidc')
  await scope.getByRole('button', { name: 'Use your own app' }).click()
  await scope.getByLabel('Issuer').fill(issuer)
  await scope.getByLabel('Client id').fill(providerClientId)
  await scope.getByLabel('Client secret').fill(providerClientSecret)
}

const signInThroughPopup = async (page: Page, open: () => Promise<void>, email: string) => {
  const popupOpened = page.waitForEvent('popup')
  await open()
  const popup = await popupOpened
  await expect(popup).toHaveURL(new RegExp(`^${ssoProviderIssuer}/`))
  await logInAtProvider(popup, email)
}

const signInStraightThroughProvider = (page: Page, email: string) =>
  signInThroughPopup(page, () => continueWith(page, email), email)

const signInThroughChosenProvider = async (page: Page, email: string, providerLabel: string) => {
  await continueWith(page, email)
  const choice = page.getByRole('button', { name: providerLabel })
  await expect(choice).toBeVisible()
  await signInThroughPopup(page, () => choice.click(), email)
}

const enforceAcmeSso = async (page: Page) => {
  await openSettings(page, 'Single sign-on')
  await fillProvider(providerFormOf(page), ssoProviderIssuer)
  await signInThroughPopup(
    page,
    () => providerFormOf(page).getByRole('button', { name: 'Enforce SSO' }).click(),
    'alice@example.com',
  )
  await expect(signInSectionOf(page)).toContainText(enforcedText)
}

const enforceAcmeSsoAsAlice = async (browser: Browser, workerStack: WorkerStack) => {
  const alicePage = await openPageAs(browser, workerStack, 'member-alice', ssoViteUrl)
  await enforceAcmeSso(alicePage)
  await alicePage.context().close()
}

const inviteToAcme = (workerStack: WorkerStack, email: string) =>
  workerStack.database.$client`
    insert into invitations (workspace_id, id, email, role, invited_by, created_at, expires_at)
    values ('workspace-acme', ${crypto.randomUUID()}, ${email}, 'member', 'member-alice', now(), now() + interval '7 days')`

const domainsSectionOf = (page: Page) => signInSectionOf(page).getByRole('region', { name: 'Domains' })

const claimTokenOf = async (workerStack: WorkerStack) =>
  (await workerStack.database.$client<{ token: string }[]>`select token from domain_claims`)[0]?.token ?? ''

const addTxtRecord = async (domain: string, record: string) => {
  const response = await fetch(`${ssoServerUrl}/test/txt-records`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ domain, record }),
  })
  expect(response.status).toBe(204)
}

test.describe('SSO', () => {
  test.use({ baseURL: ssoViteUrl, signedInAs: null, runtimeHost: false, warmRuntimes: false })

  test('As a visitor of an instance that has a workspace, I am offered no workspace creation, my email leads straight to the sign-in of this Spyria, and signed in without an invite I am told no workspace of mine opens, with no way to create one', {
    tag: ['@spec-37', '@spec-51'],
  }, async ({ page }) => {
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Sign in to Spyria' })).toBeVisible()
    await expect(creationFormOf(page)).toHaveCount(0)
    await signInStraightThroughProvider(page, 'olive@example.com')
    await expect(page.getByText(noWorkspaceText)).toBeVisible()
    await expect(creationFormOf(page)).toHaveCount(0)
    await expect(page.getByRole('button', { name: organizationSignInLabel })).toHaveCount(0)
    await expect(page.getByText(/Acme|Globex/)).toHaveCount(0)
  })

  test('As an invitee of a workspace enforcing SSO, I see its sign-in after typing my email and join through it', {
    tag: ['@spec-37'],
  }, async ({ page, browser, workerStack }) => {
    await enforceAcmeSsoAsAlice(browser, workerStack)
    await inviteToAcme(workerStack, 'nina@example.com')
    await page.goto('/')

    await test.step('my email offers this Spyria and the sign-in of my organization, and I can use another address', async () => {
      await continueWith(page, 'nina@example.com')
      await expect(page.getByText('nina@example.com', { exact: true })).toBeVisible()
      await expect(page.getByRole('button', { name: /^Continue with/ })).toHaveText([
        accountSignInLabel,
        organizationSignInLabel,
      ])
      await page.getByRole('button', { name: 'Use another address' }).click()
      await expect(page.getByRole('form', { name: 'Sign in' })).toBeVisible()
    })

    await test.step("signing in through my organization's sign-in opens the workspace that invited me", async () => {
      await signInThroughChosenProvider(page, 'nina@example.com', organizationSignInLabel)
      await expect(switcherOf(page)).toContainText('Acme')
      expect(await menuItemNamesOf(page)).toEqual(['Acme', 'Log out of Acme'])
    })
  })

  test('As a member of a workspace enforcing SSO, I cannot open it with my own account', {
    tag: ['@spec-37'],
  }, async ({ page, browser, workerStack }) => {
    await enforceAcmeSsoAsAlice(browser, workerStack)
    await page.goto('/')

    await test.step('signing in with my own account opens no workspace', async () => {
      await signInThroughChosenProvider(page, 'bob@example.com', accountSignInLabel)
      await expect(page.getByText(noWorkspaceText)).toBeVisible()
      await expect(page.getByText(/Acme/)).toHaveCount(0)
    })
  })

  test('As the first person installing Spyria, I need the setup link, then create the first workspace with my own account, which does not enforce SSO', {
    tag: ['@spec-51', '@spec-53'],
  }, async ({ page, workerStack }) => {
    await workerStack.removeAllWorkspaces()

    await test.step('without the setup link, or with a wrong one, the instance is being set up', async () => {
      await page.goto('/')
      await expect(page.getByRole('heading', { name: 'This Spyria is being set up' })).toBeVisible()
      await expect(creationFormOf(page)).toHaveCount(0)
      await expect(page.getByRole('form', { name: 'Sign in' })).toHaveCount(0)
      await page.goto('/?setup=not-the-token')
      await expect(page.getByRole('heading', { name: 'This Spyria is being set up' })).toBeVisible()
    })

    await test.step('with the setup link, I name the workspace and sign in with my own account', async () => {
      await page.goto(`/?setup=${e2eSetupToken}`)
      await expect(page.getByRole('heading', { name: 'Create a workspace' })).toBeVisible()
      await expect(page.getByText('No workspace exists on this Spyria yet. You become its Admin.')).toBeVisible()
      await creationFormOf(page).getByLabel('Workspace name').fill('Umbrella')
      await signInThroughPopup(
        page,
        () => creationFormOf(page).getByRole('button', { name: accountSignInLabel }).click(),
        'alice@example.com',
      )
      await expect(switcherOf(page)).toContainText('Umbrella')
      await openSettings(page, 'Single sign-on')
      await expect(signInSectionOf(page)).toContainText(notEnforcedText)
      await expect(providerFormOf(page).getByRole('button', { name: 'Enforce SSO' })).toBeVisible()
    })
  })

  test("As the first person installing Spyria, I create the first workspace with my organization's provider, which then enforces SSO; a provider whose discovery fails creates nothing", {
    tag: ['@spec-51', '@spec-53'],
  }, async ({ page, workerStack }) => {
    await workerStack.removeAllWorkspaces()
    await page.goto(`/?setup=${e2eSetupToken}`)
    const form = creationFormOf(page)
    await form.getByLabel('Workspace name').fill('Umbrella')
    await form.getByRole('button', { name: "Use your organization's provider instead" }).click()
    await expect(form).toContainText("Your organization's provider becomes the only way into this workspace.")
    await expect(form.getByRole('button', { name: accountSignInLabel })).toHaveCount(0)

    await test.step('a provider whose discovery fails is refused with its reason and creates nothing', async () => {
      await fillProvider(form, unreachableIssuer)
      await form.getByRole('button', { name: 'Create and sign in' }).click()
      await expect(page.getByText(discoveryFailure)).toBeVisible()
    })

    await test.step('signing in through my provider creates the workspace, which enforces SSO without showing its secret', async () => {
      await form.getByLabel('Issuer').fill(ssoProviderIssuer)
      await signInThroughPopup(
        page,
        () => form.getByRole('button', { name: 'Create and sign in' }).click(),
        'alice@example.com',
      )
      await expect(switcherOf(page)).toContainText('Umbrella')
      await openSettings(page, 'Single sign-on')
      await expect(signInSectionOf(page)).toContainText(enforcedText)
      await expect(providerFormOf(page).getByLabel('Issuer')).toHaveValue(ssoProviderIssuer)
      await expect(providerFormOf(page).getByLabel('Client secret')).toHaveValue('')
      await expect(page.locator('body')).not.toContainText(providerClientSecret)
    })
  })

  test("As the first Admin of another organization, I create my workspace from the operator's link, which then works no more; an expired or altered link offers nothing", {
    tag: ['@spec-51', '@spec-53'],
  }, async ({ page }) => {
    const link = workspaceLinkOf()

    await test.step('an expired or altered link shows the usual sign-in', async () => {
      for (const refused of [workspaceLinkOf(Math.floor(Date.now() / 1000) - 60), `${link}x`]) {
        await page.goto(`/?setup=${refused}`)
        await expect(page.getByRole('heading', { name: 'Sign in to Spyria' })).toBeVisible()
        await expect(creationFormOf(page)).toHaveCount(0)
      }
    })

    await test.step('with the link, I name the workspace, sign in with my own account and land in it alone', async () => {
      await page.goto(`/?setup=${link}`)
      await expect(page.getByText('This link creates one workspace, once. You become its Admin.')).toBeVisible()
      await creationFormOf(page).getByLabel('Workspace name').fill('Olive lab')
      await signInThroughPopup(
        page,
        () => creationFormOf(page).getByRole('button', { name: accountSignInLabel }).click(),
        'olive@example.com',
      )
      await expect(switcherOf(page)).toContainText('Olive lab')
      expect(await menuItemNamesOf(page)).toEqual(['Olive lab', 'Log out of Olive lab'])
    })

    await test.step('the link creates no other workspace', async () => {
      const mode = await page.request.get(`/auth/mode?setup=${link}`)
      expect(await mode.json()).toMatchObject({ isBeingSetUp: false, canCreateWorkspace: false })
    })
  })

  test.describe(() => {
    test.use({ signedInAs: 'member-alice' })

    test('As an Admin, I enforce SSO in Single sign-on by signing in through the provider with my own address; another address, or a provider whose discovery fails, changes nothing', {
      tag: ['@spec-37'],
    }, async ({ page }) => {
      await page.goto('/')
      await openSettings(page, 'Single sign-on')
      const form = providerFormOf(page)

      await test.step('the workspace does not enforce SSO: members sign in with their own account', async () => {
        await expect(signInSectionOf(page)).toContainText(notEnforcedText)
        await expect(form.getByRole('button', { name: 'Enforce SSO' })).toBeVisible()
        await expect(signInSectionOf(page).getByRole('button', { name: 'Stop enforcing SSO' })).toHaveCount(0)
      })

      await test.step('signing in to the provider as someone else is refused and changes nothing', async () => {
        await fillProvider(form, ssoProviderIssuer)
        await signInThroughPopup(
          page,
          () => form.getByRole('button', { name: 'Enforce SSO' }).click(),
          'bob@example.com',
        )
        await expect(
          form.getByText('Sign in as alice@example.com to confirm the provider: nothing was changed'),
        ).toBeVisible()
        await expect(signInSectionOf(page)).toContainText(notEnforcedText)
      })

      await test.step('an issuer whose discovery fails is refused with its reason', async () => {
        await form.getByLabel('Issuer').fill(unreachableIssuer)
        await form.getByRole('button', { name: 'Enforce SSO' }).click()
        await expect(form.getByText(discoveryFailure)).toBeVisible()
      })

      await test.step('signing in as myself enforces SSO, keeps me in the workspace and never shows the secret', async () => {
        await form.getByLabel('Issuer').fill(ssoProviderIssuer)
        await signInThroughPopup(
          page,
          () => form.getByRole('button', { name: 'Enforce SSO' }).click(),
          'alice@example.com',
        )
        await expect(signInSectionOf(page)).toContainText(enforcedText)
        await expect(form.getByRole('button', { name: 'Save and sign in again' })).toBeVisible()
        await expect(signInSectionOf(page).getByRole('button', { name: 'Stop enforcing SSO' })).toBeVisible()
        await expect(form.getByLabel('Provider')).toHaveValue('oidc')
        await expect(form.getByLabel('Client id')).toHaveValue(providerClientId)
        await expect(form.getByText('Secret: set')).toBeVisible()
        await expect(form.getByLabel('Client secret')).toHaveValue('')
        await expect(page.locator('body')).not.toContainText(providerClientSecret)
        await expect(switcherOf(page)).toContainText('Acme')
      })
    })

    test("As an Admin of a workspace enforcing SSO, my organization's sign-in opens only that workspace, and stopping SSO signs everyone out of it until they sign in with their own account", {
      tag: ['@spec-37'],
    }, async ({ page, browser, workerStack }) => {
      await page.goto('/')
      await enforceAcmeSso(page)
      const throughOrganization = await openPageAs(browser, workerStack, null, ssoViteUrl)

      await test.step("signing in through my organization's sign-in lists only its workspace", async () => {
        await signInThroughChosenProvider(throughOrganization, 'alice@example.com', organizationSignInLabel)
        await expect(switcherOf(throughOrganization)).toContainText('Acme')
        expect(await menuItemNamesOf(throughOrganization)).toEqual(['Acme', 'Log out of Acme'])
      })

      await test.step('stopping SSO asks to confirm, and Cancel keeps it enforced', async () => {
        await signInSectionOf(page).getByRole('button', { name: 'Stop enforcing SSO' }).click()
        const confirmation = page.getByRole('dialog', { name: 'Stop enforcing SSO' })
        await expect(confirmation).toContainText(
          'Everyone is signed out of this workspace, you included, and signs in again with their own account. Its claimed domains are released.',
        )
        await confirmation.getByRole('button', { name: 'Cancel' }).click()
        await expect(confirmation).toHaveCount(0)
      })

      await test.step('stopping SSO signs everyone out of the workspace, me included', async () => {
        await signInSectionOf(page).getByRole('button', { name: 'Stop enforcing SSO' }).click()
        await page
          .getByRole('dialog', { name: 'Stop enforcing SSO' })
          .getByRole('button', { name: 'Stop enforcing', exact: true })
          .click()
        await expect(switcherOf(page)).toContainText('Globex')
        await openMenu(page)
        await expect(page.getByRole('menuitem', { name: /^Acme/ })).toContainText('Signed out')
        await page.keyboard.press('Escape')
      })

      await test.step('a member then signs in with their own account, straight to the sign-in of this Spyria', async () => {
        const bobPage = await openPageAs(browser, workerStack, null, ssoViteUrl)
        await signInStraightThroughProvider(bobPage, 'bob@example.com')
        await expect(switcherOf(bobPage)).toContainText('Acme')
        await bobPage.context().close()
      })
      await throughOrganization.context().close()
    })

    test('As an Admin of a workspace signing in through Microsoft, inviting tells me to enter the Microsoft sign-in name', {
      tag: ['@spec-37'],
    }, async ({ page, workerStack }) => {
      const inviteFormOf = () => membersSectionOf(page).getByRole('form', { name: 'Invite member' })
      const ownProviderHint = 'No email is sent: they get in the next time they sign in with this address.'
      await page.goto('/')
      await openSettings(page, 'Members and roles')
      await membersSectionOf(page).getByRole('button', { name: 'Invite member' }).click()
      await expect(inviteFormOf()).toContainText(ownProviderHint)
      await expect(inviteFormOf()).not.toContainText('Microsoft')
      await page.keyboard.press('Escape')

      await enforceAcmeSso(page)
      await workerStack.database.$client`
        update workspace_sso set preset = 'microsoft' where workspace_id = 'workspace-acme'`
      await openSettings(page, 'Members and roles')
      await membersSectionOf(page).getByRole('button', { name: 'Invite member' }).click()
      await expect(inviteFormOf()).toContainText(
        'No email is sent: they get in the next time they sign in with Microsoft. Enter their Microsoft sign-in name, which can differ from their email address.',
      )
    })

    test("As an Admin, I claim my organization's domain with a DNS record: its addresses then sign in only through our provider, which opens each of their workspaces, and cannot create another", {
      tag: ['@spec-37'],
    }, async ({ page, browser, workerStack }) => {
      await page.goto('/')
      await enforceAcmeSso(page)
      await workerStack.database.$client`
        insert into memberships (workspace_id, user_id, role, display_name)
        values ('workspace-globex', 'member-bob', 'member', 'Bob')`
      const domains = domainsSectionOf(page)
      const claim = domains.getByRole('listitem', { name: 'example.com' })

      await test.step('claiming the domain shows the TXT record to add, and checking it before it exists claims nothing', async () => {
        await domains.getByRole('textbox', { name: 'Domain' }).fill('Example.com')
        await domains.getByRole('button', { name: 'Claim', exact: true }).click()
        await expect(claim).toContainText('Waiting for the DNS record')
        await expect(claim).toContainText(`spyria-verify=${await claimTokenOf(workerStack)}`)
        await claim.getByRole('button', { name: 'Check the record' }).click()
        await expect(domains).toContainText('The TXT record was not found at example.com yet')
        await expect(claim).toContainText('Waiting for the DNS record')
      })

      await test.step('once the record is published, checking it claims the domain', async () => {
        await addTxtRecord('example.com', `spyria-verify=${await claimTokenOf(workerStack)}`)
        await claim.getByRole('button', { name: 'Check the record' }).click()
        await expect(claim).toContainText('Claimed')
        await expect(claim.getByRole('button', { name: 'Release' })).toBeVisible()
      })

      await test.step('a member at the domain goes straight to our provider, which opens each of their workspaces', async () => {
        const bobPage = await openPageAs(browser, workerStack, null, ssoViteUrl)
        await signInStraightThroughProvider(bobPage, 'bob@example.com')
        await expect(switcherOf(bobPage)).toContainText('Acme')
        expect(await menuItemNamesOf(bobPage)).toEqual(['Acme', 'Log out of Acme', 'Globex', 'Log out of Globex'])
        await bobPage.context().close()
      })

      await test.step('releasing the domain frees it', async () => {
        await claim.getByRole('button', { name: 'Release' }).click()
        await expect(claim).toHaveCount(0)
      })
    })
  })
})
