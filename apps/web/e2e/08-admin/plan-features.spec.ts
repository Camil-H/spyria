import { expect, hostsSectionOf, mainOf, openRoles, openSettings, type Page, test } from '../fixtures'
import type { WorkerStack } from '../stack'

const putAcmeOn = (workerStack: WorkerStack, plan: 'starter' | 'team') =>
  workerStack.database.$client`
    insert into workspace_plans (workspace_id, plan, changed_at) values ('workspace-acme', ${plan}, now())
    on conflict (workspace_id) do update set plan = excluded.plan`

const noteIn = (page: Page, region: string) => mainOf(page).getByRole('region', { name: region }).getByRole('note')

test.describe('Plan features', () => {
  test.use({ runtimeHost: false, warmRuntimes: false })

  test('As an Admin on the free plan, I see custom roles and runtime hosts marked as Team Plan features, and Upgrade takes me to Plan and billing', {
    tag: ['@spec-53'],
  }, async ({ page, workerStack }) => {
    await putAcmeOn(workerStack, 'starter')
    await page.goto('/')
    await openRoles(page, 'Workspace roles')
    await expect(mainOf(page).getByRole('button', { name: 'New role' })).toBeDisabled()
    await expect(noteIn(page, 'Workspace roles')).toHaveText('Custom roles: Team Plan feature. Upgrade.')

    await openSettings(page, 'Runtimes')
    await expect(hostsSectionOf(page).getByRole('button', { name: 'Add runtime host' })).toBeDisabled()
    await expect(hostsSectionOf(page).getByRole('note')).toHaveText(
      'Runtime hosts, for Pi chats and dev chats with quality gates: Team Plan feature. Upgrade.',
    )
    await hostsSectionOf(page).getByRole('link', { name: 'Upgrade.' }).click()
    await expect(mainOf(page).getByRole('heading', { level: 1, name: 'Plan and billing' })).toBeVisible()
    await expect(mainOf(page).getByRole('button', { name: 'Upgrade to Team' })).toBeVisible()
  })

  test('As an Admin on Team, I see the audit log export marked as an Enterprise Plan feature, with a link to ask for it', {
    tag: ['@spec-53'],
  }, async ({ page, workerStack }) => {
    await putAcmeOn(workerStack, 'team')
    await page.goto('/')
    await openSettings(page, 'Audit log')
    const auditLog = mainOf(page).getByRole('region', { name: 'Audit log' })
    await expect(auditLog.getByRole('button', { name: 'Export CSV' })).toBeDisabled()
    await expect(auditLog.getByRole('note').filter({ hasText: 'Exporting the audit log' })).toHaveText(
      'Exporting the audit log: Enterprise Plan feature. Upgrade.',
    )
    await expect(auditLog.getByRole('link', { name: 'Upgrade.' }).first()).toHaveAttribute(
      'href',
      'mailto:sales@example.com',
    )
  })

  test('As an Admin of a workspace that fell from Enterprise to Team, I keep audit records forever again, and the log records it', {
    tag: ['@spec-53'],
  }, async ({ page, workerStack }) => {
    await workerStack.database.$client`
      insert into audit_settings (workspace_id, retention_days) values ('workspace-acme', 30)
      on conflict (workspace_id) do update set retention_days = 30`
    await putAcmeOn(workerStack, 'team')
    await page.goto('/')
    await openSettings(page, 'Audit log')
    const auditLog = mainOf(page).getByRole('region', { name: 'Audit log' })
    const keepForever = auditLog.getByRole('button', { name: 'Keep audit records forever' })
    await expect(auditLog).toContainText('Audit records are kept: 30 days')
    await expect(auditLog.getByRole('form', { name: 'Retention' })).toHaveCount(0)
    await expect(auditLog.getByRole('note').filter({ hasText: 'Choosing how long audit records are kept' })).toHaveText(
      'Choosing how long audit records are kept: Enterprise Plan feature. Upgrade.',
    )

    await keepForever.click()
    await expect(auditLog).toContainText('Audit records are kept: Forever')
    await expect(keepForever).toHaveCount(0)
    await expect(auditLog.getByRole('list', { name: 'Audit records' }).getByRole('listitem').first()).toContainText(
      /Alice\s*Changed how long audit records are kept\s*Forever/,
    )
    await expect
      .poll(
        async () =>
          (
            await workerStack.database.$client<{ days: number | null }[]>`
              select retention_days as days from audit_settings where workspace_id = 'workspace-acme'`
          )[0]?.days,
      )
      .toBeNull()

    await page.reload()
    await expect(auditLog).toContainText('Audit records are kept: Forever')
    await expect(keepForever).toHaveCount(0)
  })
})
