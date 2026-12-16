import { createHash, createHmac } from 'node:crypto'

export type WorkspaceLinkSettings = { origin: string; key: string }
type Fetcher = (url: string, init: RequestInit) => Promise<Response>

const linkLifetimeSeconds = 7 * 24 * 60 * 60
const revocationAnswers: Record<string, string> = {
  revoked: 'The link is revoked: it creates no workspace',
  already_revoked: 'The link was already revoked',
  already_used: 'The link was already used: it created a workspace, which revoking does not undo',
}

export const workspaceLinkKeyOf = (tokenSecret: string) =>
  createHash('sha512').update(`${tokenSecret}:workspace-link`).digest('hex')

export const newWorkspaceLink = (
  { origin, key }: WorkspaceLinkSettings,
  { id = crypto.randomUUID(), now = Date.now() }: { id?: string; now?: number } = {},
) => {
  const expiresAtSeconds = Math.floor(now / 1000) + linkLifetimeSeconds
  const signature = createHmac('sha384', key).update(`workspace-link.${id}.${expiresAtSeconds}`).digest('base64url')
  return {
    link: `${origin}/?${new URLSearchParams({ setup: `${id}.${expiresAtSeconds}.${signature}` })}`,
    expiresAt: new Date(expiresAtSeconds * 1000),
  }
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
