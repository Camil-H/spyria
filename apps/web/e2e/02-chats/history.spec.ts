import type { Page } from '../fixtures'
import type { WorkerStack } from '../stack'
import { billedViteUrl } from '../stack-ports'
import { expect, mainOf, messageContaining, newChannel, openChat, postMessages, test } from './fixtures'

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 3_600_000).toISOString()
const hiddenNotice = 'Messages older than 90 days are hidden'

const openSpringPlanningOnStarter = async (page: Page, workerStack: WorkerStack) => {
  const sql = workerStack.database.$client
  await page.goto('/')
  await newChannel(page, 'Spring planning', 'Public')
  const [chat] = await sql<{ id: string }[]>`select id from chats where name = 'Spring planning'`
  const chatId = chat?.id ?? ''
  await sql`update chats set created_at = now() - interval '200 days' where id = ${chatId}`
  await postMessages(workerStack, chatId, [
    { id: 'message-spring-plan', body: 'The plan from spring', createdAt: daysAgo(120) },
    { id: 'message-winter-plan', body: 'The plan for winter', createdAt: daysAgo(2) },
  ])
  await sql`
    insert into workspace_plans (workspace_id, plan, changed_at) values ('workspace-acme', 'starter', now())
    on conflict (workspace_id) do update set plan = 'starter'`
  await page.reload()
  await openChat(page, 'Spring planning')
  await expect(messageContaining(page, 'The plan for winter')).toBeVisible()
}

test.describe('History', () => {
  test.afterEach(async ({ workerStack }) => {
    await workerStack.database.$client`delete from workspace_plans where workspace_id = 'workspace-acme'`
  })

  test.describe('with billing on', () => {
    test.use({ baseURL: billedViteUrl, runtimeHost: false, warmRuntimes: false })

    test('As a member on the free plan, I see that older messages are hidden', {
      tag: ['@spec-54'],
    }, async ({ page, workerStack }) => {
      await openSpringPlanningOnStarter(page, workerStack)
      await expect(mainOf(page).getByText(hiddenNotice)).toBeVisible()
      await expect(messageContaining(page, 'The plan from spring')).toHaveCount(0)
    })
  })

  test('As a member of a Spyria without billing, I keep older messages even when a plan was recorded for my workspace', {
    tag: ['@spec-54'],
  }, async ({ page, workerStack }) => {
    await openSpringPlanningOnStarter(page, workerStack)
    await expect(messageContaining(page, 'The plan from spring')).toBeVisible()
    await expect(mainOf(page).getByText(hiddenNotice)).toHaveCount(0)
  })
})
