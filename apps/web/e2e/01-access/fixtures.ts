import { createHash, createHmac } from 'node:crypto'
import { expect, type Page } from '@playwright/test'
import { mainOf, sidebarOf, ssoProviderIssuer, switcherOf } from '../fixtures.ts'
import type { WorkerStack } from '../stack'
import { e2eTokenSecret } from '../stack-ports.ts'

export * from '../fixtures.ts'

export const signedOutScreenOf = (page: Page, workspaceName: string) =>
  page.getByText(`You are signed out of ${workspaceName}`)
export const anySignedOutScreenOf = (page: Page) => page.getByText(/You are signed out of/)
export const signInButtonOf = (page: Page) => page.getByRole('button', { name: 'Sign in' })
export const creationFormOf = (page: Page) => page.getByRole('form', { name: 'Create a workspace' })
export const settingsLinkOf = (page: Page) => sidebarOf(page).getByRole('link', { name: 'Workspace settings' })
export const onePixelPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
  'base64',
)
export const logInAtProvider = async (popup: Page, email: string) => {
  const popupClosed = popup.waitForEvent('close')
  await popup.locator('#login').fill(email)
  await popup.locator('#password').fill('password')
  await popup.locator('#submit-login').click()
  await popupClosed
}
export const continueWith = async (page: Page, email: string) => {
  await page.getByRole('form', { name: 'Sign in' }).getByRole('textbox', { name: 'Email' }).fill(email)
  await page.getByRole('button', { name: 'Continue' }).click()
}
export const signInThroughProvider = async (page: Page, email: string) => {
  const popupOpened = page.waitForEvent('popup')
  await signInButtonOf(page).click()
  await logInAtProvider(await popupOpened, email)
}
export const openMenu = async (page: Page) => {
  await switcherOf(page).click()
  await expect(page.getByRole('menu')).toBeVisible()
}
export const menuItemNamesOf = async (page: Page) => {
  await openMenu(page)
  const itemNames = await page
    .getByRole('menuitem')
    .evaluateAll((items) => items.map((item) => item.getAttribute('aria-label') ?? item.textContent?.trim()))
  await page.keyboard.press('Escape')
  return itemNames
}
export const logOutOf = async (page: Page, workspaceName: string) => {
  await openMenu(page)
  await page.getByRole('menuitem', { name: `Log out of ${workspaceName}` }).click()
  await page
    .getByRole('dialog', { name: `Log out of ${workspaceName}` })
    .getByRole('button', { name: 'Log out' })
    .click()
}
export const insertWorkspaceRole = async (
  workerStack: WorkerStack,
  id: string,
  name: string,
  permissions: string[],
) => {
  await workerStack.database.$client`
    insert into workspace_roles (workspace_id, id, name, built_in) values ('workspace-acme', ${id}, ${name}, false)`
  for (const permission of permissions)
    await workerStack.database.$client`
      insert into workspace_role_permissions (workspace_id, role_id, permission)
      values ('workspace-acme', ${id}, ${permission})`
}
export const giveWorkspaceRole = (workerStack: WorkerStack, memberId: string, roleId: string) =>
  workerStack.database.$client`
    update memberships set role = ${roleId} where workspace_id = 'workspace-acme' and user_id = ${memberId}`
export const membersSectionOf = (page: Page) => mainOf(page).getByRole('region', { name: 'Members' })
export const pendingInvitesOf = (page: Page) =>
  membersSectionOf(page).getByRole('list', { name: 'Pending invites' }).getByRole('listitem')
export const chooseMemberAction = async (page: Page, name: string, action: string) => {
  await membersSectionOf(page)
    .getByRole('button', { name: `Actions for ${name}` })
    .click()
  await page.getByRole('menuitem', { name: action }).click()
}
export const invite = async (page: Page, email: string) => {
  await membersSectionOf(page).getByRole('button', { name: 'Invite member' }).click()
  const form = membersSectionOf(page).getByRole('form', { name: 'Invite member' })
  await form.getByRole('textbox', { name: 'Email' }).fill(email)
  await form.getByRole('combobox', { name: 'Role' }).selectOption('member')
  await form.getByRole('button', { name: 'Invite' }).click()
}
export const signInThroughPopup = async (page: Page, open: () => Promise<void>, email: string) => {
  const popupOpened = page.waitForEvent('popup')
  await open()
  const popup = await popupOpened
  await expect(popup).toHaveURL(new RegExp(`^${ssoProviderIssuer}/`))
  await logInAtProvider(popup, email)
}
export const workspaceLinkOf = (expiresAtSeconds = Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60) => {
  const id = crypto.randomUUID()
  const key = createHash('sha512').update(`${e2eTokenSecret}:workspace-link`).digest('hex')
  const signature = createHmac('sha384', key).update(`workspace-link.${id}.${expiresAtSeconds}`).digest('base64url')
  return `${id}.${expiresAtSeconds}.${signature}`
}
