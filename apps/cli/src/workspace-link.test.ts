import { expect, test } from 'bun:test'
import { newWorkspaceLink, revokeWorkspaceLink, workspaceLinkKeyOf } from './workspace-link.ts'

const settings = { origin: 'https://spyria.example.com', key: workspaceLinkKeyOf('integration-test-secret') }
const weekMilliseconds = 7 * 24 * 60 * 60 * 1000
const linkOfServerTest =
  'https://spyria.example.com/?setup=link-1.2000000000.Zy-B9wJ0NENw9_460WYN5479yR3e24Z5VomvGXZYL7zVtfAOqc0vho0zszkG171f'

test('a link opens the creation screen with its id, its expiry 7 days ahead and the signature the server checks', () => {
  expect(newWorkspaceLink(settings, { id: 'link-1', now: 2_000_000_000_000 - weekMilliseconds + 999 })).toEqual({
    link: linkOfServerTest,
    expiresAt: new Date(2_000_000_000_000),
  })
  const [first, second] = [newWorkspaceLink(settings), newWorkspaceLink(settings)]
  expect(first.link).not.toBe(second.link)
})

test('revoking sends the link to the server that printed it and says what became of it', async () => {
  const requests: { url: string; body: unknown }[] = []
  const answering = (status: number, body: object) => async (url: string, init: RequestInit) => {
    requests.push({ url, body: JSON.parse(String(init.body)) })
    return Response.json(body, { status })
  }
  expect(await revokeWorkspaceLink(linkOfServerTest, answering(200, { status: 'revoked' }))).toBe(
    'The link is revoked: it creates no workspace',
  )
  expect(requests).toEqual([
    {
      url: 'https://spyria.example.com/auth/workspace-links/revoke',
      body: { link: 'link-1.2000000000.Zy-B9wJ0NENw9_460WYN5479yR3e24Z5VomvGXZYL7zVtfAOqc0vho0zszkG171f' },
    },
  ])
  expect(await revokeWorkspaceLink(linkOfServerTest, answering(200, { status: 'already_used' }))).toBe(
    'The link was already used: it created a workspace, which revoking does not undo',
  )
  expect(
    (await revokeWorkspaceLink(linkOfServerTest, answering(400, { error: 'workspace_link_not_valid' })).catch(
      (error: Error) => error,
    )) as Error,
  ).toMatchObject({ message: 'This link was not printed by this Spyria, or has expired: it creates no workspace' })
})

test('revoking refuses anything but a whole link, asking no server', async () => {
  const unreachable = async () => {
    throw new Error('no request expected')
  }
  for (const notALink of ['link-1.2000000000.signature', 'https://spyria.example.com/', ''])
    expect(((await revokeWorkspaceLink(notALink, unreachable).catch((error: Error) => error)) as Error).message).toBe(
      'Pass the whole link that spyria workspace-link printed',
    )
})
