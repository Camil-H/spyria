import { createHmac, randomInt } from 'node:crypto'
import type { Database } from '@spyria/db/postgres'
import { externalGuestRoleId } from '@spyria/kernel'
import { isSameSecret } from './same-secret.ts'

const codeDigits = 8
const maximumFailedAttempts = 5
export const guestEmailCodeMinutes = 10

export const newGuestEmailCode = () => String(randomInt(0, 10 ** codeDigits)).padStart(codeDigits, '0')

export const keyedHashOf = (secret: string, text: string) => createHmac('sha256', secret).update(text).digest('hex')

export const guestEmailCodeHashOf = (secret: string, email: string, code: string) =>
  keyedHashOf(secret, `guest email code\n${email}\n${code}`)

export const eligibleGuestWorkspacesOf = (database: Database, email: string) =>
  database.$client<{ workspaceId: string; name: string }[]>`
    select workspaces.workspace_id as "workspaceId", workspaces.name from workspaces
    where workspaces.deleted_at is null and workspaces.suspended_at is null
      and exists(select 1 from workspace_sso where workspace_sso.workspace_id = workspaces.workspace_id)
      and exists(select 1 from domain_claims where domain_claims.workspace_id = workspaces.workspace_id
        and domain_claims.verified_at is not null)
      and not exists(select 1 from domain_claims join workspaces claiming using (workspace_id)
        where domain_claims.domain = split_part(${email}, '@', 2) and domain_claims.verified_at is not null
          and claiming.deleted_at is null)
      and (
        exists(select 1 from invitations where invitations.workspace_id = workspaces.workspace_id
          and invitations.email = ${email} and invitations.role = ${externalGuestRoleId}
          and invitations.revoked_at is null and invitations.accepted_at is null and invitations.expires_at > now())
        or exists(select 1 from memberships join users on users.id = memberships.user_id
          where memberships.workspace_id = workspaces.workspace_id and users.email = ${email}
            and memberships.role = ${externalGuestRoleId} and memberships.removed_at is null
            and (memberships.access_expires_at is null or memberships.access_expires_at > now())))
    order by workspaces.created_at`

export const hasGuestEmailCodeWorkspace = async (database: Database) =>
  (
    await database.$client`
      select 1 from workspaces
      where workspaces.deleted_at is null
        and exists(select 1 from workspace_sso where workspace_sso.workspace_id = workspaces.workspace_id)
        and exists(select 1 from domain_claims where domain_claims.workspace_id = workspaces.workspace_id
          and domain_claims.verified_at is not null)
      limit 1`
  ).length > 0

export const storeGuestEmailCode = (
  database: Database,
  { email, workspaceIds, codeHash }: { email: string; workspaceIds: readonly string[]; codeHash: string },
) =>
  database.$client.begin(async (sql) => {
    await sql`delete from guest_email_codes where email = ${email}`
    await sql`
      insert into guest_email_codes (workspace_id, email, code_hash, expires_at)
      select workspace_id, ${email}, ${codeHash}, now() + ${`${guestEmailCodeMinutes} minutes`}::interval
      from unnest(${workspaceIds}::text[]) as code(workspace_id)`
  })

export const consumeGuestEmailCode = (database: Database, email: string, codeHash: string) =>
  database.$client.begin(async (sql) => {
    const codes = await sql<{ workspaceId: string; codeHash: string }[]>`
      select workspace_id as "workspaceId", code_hash as "codeHash" from guest_email_codes
      where email = ${email} and expires_at > now()
      for update`
    const [stored] = codes
    if (!stored) return []
    if (isSameSecret(stored.codeHash, codeHash)) {
      await sql`delete from guest_email_codes where email = ${email}`
      return codes.map(({ workspaceId }) => workspaceId)
    }
    await sql`update guest_email_codes set failed_attempts = failed_attempts + 1 where email = ${email}`
    await sql`delete from guest_email_codes where email = ${email} and failed_attempts >= ${maximumFailedAttempts}`
    return []
  })
