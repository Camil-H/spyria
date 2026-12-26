import { afterAll, expect, test } from 'bun:test'
import { createReleaseCheck } from './release-check.ts'

let answers: Response[] = []
let requests = 0
const github = Bun.serve({
  port: 0,
  fetch: () => {
    requests++
    return answers.shift() ?? new Response('down', { status: 503 })
  },
})
afterAll(() => void github.stop(true))
const hour = 60 * 60_000

test('the latest release is asked of GitHub at most every 6 hours, and a failed check keeps the last answer and retries sooner', async () => {
  let now = 0
  const latest = createReleaseCheck({ githubApi: github.url.origin, now: () => now })
  answers = [Response.json({ tag_name: 'v1.4.0' })]
  expect(await latest()).toEqual({
    version: '1.4.0',
    notesUrl: 'https://github.com/Camil-H/spyria/releases/tag/v1.4.0',
  })
  now = 5 * hour
  expect(await latest()).toMatchObject({ version: '1.4.0' })
  expect(requests).toBe(1)
  now = 6 * hour
  expect(await latest()).toMatchObject({ version: '1.4.0' })
  expect(requests).toBe(2)
  now = 6 * hour + 16 * 60_000
  answers = [Response.json({ tag_name: 'v1.5.0' })]
  expect(await latest()).toMatchObject({ version: '1.5.0' })
  expect(requests).toBe(3)
})

test('a latest release that is not a stable version is not offered', async () => {
  const latest = createReleaseCheck({ githubApi: github.url.origin })
  answers = [Response.json({ tag_name: 'v2.0.0-rc.1' })]
  expect(await latest()).toBeNull()
})

test('a fresh check asks GitHub even within 6 hours, and offers nothing when GitHub does not answer', async () => {
  const latest = createReleaseCheck({ githubApi: github.url.origin, now: () => 0 })
  answers = [Response.json({ tag_name: 'v1.4.0' })]
  expect(await latest()).toMatchObject({ version: '1.4.0' })
  answers = [Response.json({ tag_name: 'v1.5.0' })]
  expect(await latest({ fresh: true })).toMatchObject({ version: '1.5.0' })
  expect(await latest()).toMatchObject({ version: '1.5.0' })
  answers = []
  expect(await latest({ fresh: true })).toBeNull()
  expect(await latest()).toMatchObject({ version: '1.5.0' })
})
