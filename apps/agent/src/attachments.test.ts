import { afterAll, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isReplaceablePath,
  maximumInlineImageBytes,
  noPromptCapabilities,
  promptBlocksOf,
  promptCapabilitiesOf,
  saveAttachment,
} from './attachments.ts'

const base = mkdtempSync(join(tmpdir(), 'spyria-attachments-test-'))
const directory = join(base, 'attachments')
const workspace = join(base, 'workspace')
const outsideFolder = join(base, 'outside')
for (const folder of [directory, workspace, outsideFolder]) mkdirSync(folder)
const directories = { attachments: directory, workspace }
const places = { ...directories, uploadedPaths: new Map<string, string>() }
afterAll(() => rmSync(base, { recursive: true, force: true }))

const savedPathOf = async (id: string, name: string, bytes: Uint8Array | string) => {
  const response = await saveAttachment(places, { id, name, content: Buffer.from(bytes).toString('base64') })
  return String(((await response.json()) as { path: string }).path)
}
const attachmentBlock = (path: string, mimeType: string) => ({ type: 'attachment', path, mimeType })
const everyCapability = { image: true, audio: true }

test('an attachment is saved under its id with its own name, which can never leave its directory', async () => {
  const path = await savedPathOf('a1', 'photo.png', 'png bytes')
  expect(path).toBe(join(directory, 'a1', 'photo.png'))
  expect(await Bun.file(path).text()).toBe('png bytes')
  expect(await savedPathOf('a2', '../../escape.txt', 'x')).toBe(join(directory, 'a2', 'escape.txt'))
  expect(await savedPathOf('a3', '..\\..\\escape.txt', 'x')).toBe(join(directory, 'a3', 'escape.txt'))
  expect(await savedPathOf('a4', '..', 'x')).toBe(join(directory, 'a4', 'file'))
})

test('a name longer than a file name may be is cut to 255 bytes on a character boundary, keeping its extension', async () => {
  const path = await savedPathOf('a5', `${'会'.repeat(120)}.pdf`, 'x')
  const fileName = path.split('/').at(-1) ?? ''
  expect(fileName).toBe(`${'会'.repeat(83)}.pdf`)
  expect(Buffer.byteLength(fileName)).toBeLessThanOrEqual(255)
  expect(await Bun.file(path).text()).toBe('x')
})

test.each([{ id: '../a', content: 'eA==' }, { id: 'a/b', content: 'eA==' }, { id: '', content: 'eA==' }, { id: 'a1' }])(
  'an attachment with an id that is not a plain token or without content is refused: %p',
  async (body) => {
    expect((await saveAttachment(places, { ...body, name: 'x.png' })).status).toBe(400)
  },
)

test('a harness declares which attachments it reads in its prompt capabilities, and reads none when it declares nothing', () => {
  expect(
    promptCapabilitiesOf({ agentCapabilities: { promptCapabilities: { image: true, embeddedContext: true } } }),
  ).toEqual({ image: true, audio: false })
  expect(promptCapabilitiesOf({})).toEqual(noPromptCapabilities)
})

test('an image or a sound is given to the harness inline when it reads that kind, after the text, and a PDF or a video only as its path', async () => {
  const image = await savedPathOf('i1', 'photo.png', 'image')
  const pdf = await savedPathOf('p1', 'report.pdf', 'pdf')
  const audio = await savedPathOf('s1', 'song.mp3', 'audio')
  const video = await savedPathOf('v1', 'clip.mp4', 'video')
  const content = [
    attachmentBlock(image, 'image/png'),
    { type: 'text', text: 'What is this?' },
    attachmentBlock(pdf, 'application/pdf'),
    attachmentBlock(audio, 'audio/mpeg'),
    attachmentBlock(video, 'video/mp4'),
  ]
  expect(await promptBlocksOf(directories, content, everyCapability)).toEqual([
    { type: 'text', text: 'What is this?' },
    { type: 'image', mimeType: 'image/png', data: Buffer.from('image').toString('base64') },
    { type: 'audio', mimeType: 'audio/mpeg', data: Buffer.from('audio').toString('base64') },
  ])
  expect(await promptBlocksOf(directories, content, noPromptCapabilities)).toEqual([
    { type: 'text', text: 'What is this?' },
  ])
})

test('an image over the size models accept, or a path outside the attachments, stays out of the prompt', async () => {
  const large = await savedPathOf('l1', 'large.png', new Uint8Array(maximumInlineImageBytes + 1))
  const outside = join(directory, '..', 'outside.png')
  expect(
    await promptBlocksOf(
      directories,
      [
        attachmentBlock(large, 'image/png'),
        attachmentBlock(outside, 'image/png'),
        attachmentBlock(directory, 'image/png'),
      ],
      everyCapability,
    ),
  ).toEqual([])
})

const saved = async (body: Record<string, unknown>) => {
  const response = await saveAttachment(places, { id: crypto.randomUUID(), content: 'bmV3', ...body })
  return { status: response.status, path: ((await response.json()) as { path?: string }).path }
}

test('a new version replaces the file at its path in the workspace, creating its folder, and the agent is told that path', async () => {
  mkdirSync(join(workspace, 'brand'))
  writeFileSync(join(workspace, 'brand', 'hero.png'), 'old')
  expect(await saved({ name: 'hero final.png', replaces: 'brand/hero.png' })).toEqual({
    status: 200,
    path: join(workspace, 'brand', 'hero.png'),
  })
  expect(await Bun.file(join(workspace, 'brand', 'hero.png')).text()).toBe('new')
  expect(await saved({ name: 'logo.svg', replaces: 'brand/new/logo.svg' })).toMatchObject({ status: 200 })
  expect(await Bun.file(join(workspace, 'brand', 'new', 'logo.svg')).text()).toBe('new')
  expect(readdirSync(join(workspace, 'brand')).sort()).toEqual(['hero.png', 'new'])
})

test.each([
  '',
  '/etc/passwd',
  '../outside.txt',
  'brand/../../outside.txt',
  './a.txt',
  'a//b.txt',
  '.git/config',
  'a\\b.txt',
])('a replaced path that is not a plain path inside the workspace is refused: %p', async (replaces) => {
  expect(isReplaceablePath(replaces)).toBe(false)
  expect((await saved({ name: 'x.txt', replaces })).status).toBe(400)
})

test('a replaced path through a link to a folder outside the workspace, or onto a folder, is refused and writes nothing', async () => {
  symlinkSync(outsideFolder, join(workspace, 'linked'))
  expect((await saved({ name: 'x.txt', replaces: 'linked/x.txt' })).status).toBe(400)
  expect((await saved({ name: 'x.txt', replaces: 'linked/deeper/x.txt' })).status).toBe(400)
  expect(readdirSync(outsideFolder)).toEqual([])
  mkdirSync(join(workspace, 'folder'))
  expect((await saved({ name: 'x.txt', replaces: 'folder' })).status).toBe(400)
})

test('an upload lands in uploads/ under its own name, numbered when the name is taken, and never replaces a file', async () => {
  expect((await saved({ name: 'image.png', isUpload: true })).path).toBe(join(workspace, 'uploads', 'image.png'))
  expect((await saved({ name: 'image.png', isUpload: true })).path).toBe(join(workspace, 'uploads', 'image (2).png'))
  expect((await saved({ name: '../image.png', isUpload: true })).path).toBe(join(workspace, 'uploads', 'image (3).png'))
  expect(await Bun.file(join(workspace, 'uploads', 'image.png')).text()).toBe('new')
  expect(existsSync(join(workspace, 'uploads', '.gitignore'))).toBe(false)
})

test('an upload saved again under the same id, when its prompt is retried, rewrites its first file instead of adding a copy', async () => {
  const first = await saved({ id: 'retried-1', name: 'retried.png', isUpload: true })
  const again = await saved({ id: 'retried-1', name: 'retried.png', isUpload: true, content: 'YWdhaW4=' })
  expect(again).toEqual(first)
  expect(await Bun.file(join(workspace, 'uploads', 'retried.png')).text()).toBe('again')
  expect(readdirSync(join(workspace, 'uploads')).filter((name) => name.startsWith('retried'))).toEqual(['retried.png'])
})

test('in a git workspace, uploads stay out of commits while a replaced file is a change like any other', async () => {
  const repository = join(base, 'repository')
  mkdirSync(join(repository, '.git'), { recursive: true })
  const gitDirectories = { attachments: directory, workspace: repository, uploadedPaths: new Map<string, string>() }
  await saveAttachment(gitDirectories, { id: 'g1', name: 'brief.pdf', content: 'eA==', isUpload: true })
  expect(await Bun.file(join(repository, 'uploads', '.gitignore')).text()).toBe('*\n')
  await saveAttachment(gitDirectories, { id: 'g2', name: 'logo.png', content: 'eA==', replaces: 'logo.png' })
  expect(readdirSync(repository).sort()).toEqual(['.git', 'logo.png', 'uploads'])
})

test('an image saved in the workspace reaches the harness inline like one saved with the attachments', async () => {
  const { path = '' } = await saved({ name: 'inline.png', isUpload: true })
  expect(await promptBlocksOf(directories, [attachmentBlock(path, 'image/png')], everyCapability)).toEqual([
    { type: 'image', mimeType: 'image/png', data: Buffer.from('new').toString('base64') },
  ])
})
