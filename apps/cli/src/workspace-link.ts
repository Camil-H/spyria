import { createHash, createHmac } from 'node:crypto'
import type { Flags } from './flags.ts'
import { type Fetcher, type OperatorSettings, requestOperator } from './operator-api.ts'
import { tableLinesOf } from './terminal.ts'

export type WorkspaceLinkSettings = OperatorSettings
export type WorkspaceLinkCommand =
  | { kind: 'issue'; note: string | undefined }
  | { kind: 'list' }
  | { kind: 'revoke'; link: string }
type WorkspaceLinkListing = {
  id: string
  note: string | null
  status: 'pending' | 'used' | 'revoked' | 'expired'
  issuedAt: string | null
  expiresAt: string
  usedAt: string | null
  revokedAt: string | null
}

const linkLifetimeSeconds = 7 * 24 * 60 * 60
export const workspaceLinkNoteMaxLength = 200
const revocationAnswers: Record<string, string> = {
  revoked: 'The link is revoked: it creates no workspace',
  already_revoked: 'The link was already revoked',
  already_used: 'The link was already used: it created a workspace, which revoking does not undo',
}

export const workspaceLinkKeyOf = (tokenSecret: string) =>
  createHash('sha512').update(`${tokenSecret}:workspace-link`).digest('hex')

export const workspaceLinkCommandOf = ({ values, switches }: Flags): WorkspaceLinkCommand => {
  if (switches.has('revoke')) throw new Error('spyria workspace-link --revoke takes the link to revoke')
  if (switches.has('note'))
    throw new Error('spyria workspace-link --note takes a note, for example --note "Umbrella Corp"')
  if (values.list !== undefined) throw new Error('spyria workspace-link --list takes no value')
  const given = [values.revoke !== undefined, switches.has('list'), values.note !== undefined].filter(Boolean)
  if (given.length > 1) throw new Error('spyria workspace-link takes one of --note, --list or --revoke')
  if (values.revoke !== undefined) return { kind: 'revoke', link: values.revoke }
  if (switches.has('list')) return { kind: 'list' }
  const note = values.note?.trim()
  if (note !== undefined && note.length > workspaceLinkNoteMaxLength)
    throw new Error(`A note holds at most ${workspaceLinkNoteMaxLength} characters`)
  return { kind: 'issue', note: note || undefined }
}

export const newWorkspaceLink = (
  { origin, key }: WorkspaceLinkSettings,
  { id = crypto.randomUUID(), now = Date.now() }: { id?: string; now?: number } = {},
) => {
  const expiresAtSeconds = Math.floor(now / 1000) + linkLifetimeSeconds
  const signature = createHmac('sha384', key).update(`workspace-link.${id}.${expiresAtSeconds}`).digest('base64url')
  return {
    id,
    link: `${origin}/?${new URLSearchParams({ setup: `${id}.${expiresAtSeconds}.${signature}` })}`,
    expiresAt: new Date(expiresAtSeconds * 1000),
  }
}

export const issueWorkspaceLink = async (
  settings: WorkspaceLinkSettings,
  note: string | undefined,
  fetcher: Fetcher = fetch,
  newLink: () => ReturnType<typeof newWorkspaceLink> = () => newWorkspaceLink(settings),
) => {
  const issued = newLink()
  await requestOperator(
    settings,
    {
      method: 'POST',
      path: '/operator/workspace-links',
      body: { id: issued.id, expiresAt: issued.expiresAt.getTime(), note },
    },
    fetcher,
  )
  return issued
}

export const listWorkspaceLinks = async (settings: WorkspaceLinkSettings, fetcher: Fetcher = fetch) => {
  const response = await requestOperator(settings, { method: 'GET', path: '/operator/workspace-links' }, fetcher)
  return ((await response.json()) as { links: WorkspaceLinkListing[] }).links
}

const dayOf = (timestamp: string | null) => timestamp?.slice(0, 10) ?? '-'

export const workspaceLinkLinesOf = (links: readonly WorkspaceLinkListing[]) => {
  if (links.length === 0) return ['No link issued yet: spyria workspace-link --note "<who it is for>" prints one']
  const rows = links.map((link) => [
    link.status,
    dayOf(link.issuedAt),
    link.status === 'used'
      ? dayOf(link.usedAt)
      : link.status === 'revoked'
        ? dayOf(link.revokedAt)
        : dayOf(link.expiresAt),
    link.id,
    link.note ?? '',
  ])
  return tableLinesOf(['Status', 'Issued', 'Used, revoked or expires', 'Link id', 'Note'], rows)
}

export const revokeWorkspaceLink = async (link: string, fetcher: Fetcher = fetch) => {
  const url = URL.parse(link)
  const token = url?.searchParams.get('setup')
  if (!url || !token) throw new Error('Pass the whole link that spyria workspace-link printed')
  const response = await fetcher(`${url.origin}/auth/workspace-links/revoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ link: token }),
  }).catch((cause: unknown) => {
    throw new Error(`${url.origin} does not answer: check that Spyria runs, then try again`, { cause })
  })
  if (response.status === 400)
    throw new Error('This link was not printed by this Spyria, or has expired: it creates no workspace')
  if (!response.ok) throw new Error(`${url.origin} refused the revocation with ${response.status}: try again`)
  const { status } = (await response.json()) as { status: string }
  return revocationAnswers[status] ?? status
}

export const assertServesSeveralOrganizations = (organizations: string | undefined, setupCommand: string) => {
  if (organizations === 'one')
    throw new Error(
      `This Spyria serves one organization, which holds a single workspace: to serve several, run ${setupCommand} --organizations several`,
    )
}
