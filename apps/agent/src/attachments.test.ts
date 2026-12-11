import { afterAll, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isReplaceablePath,
  maximumAttachmentBytes,
  maximumInlineImageBytes,
  noPromptCapabilities,
  promptBlocksOf,
  promptCapabilitiesOf,
  saveAttachment,
} from './attachments.ts'
import { visibleEntriesOf } from './workspace.ts'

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

test('in a git workspace, each upload is excluded from commits by its own name while it stays listed, and a replaced file is a change like any other', async () => {
  const repository = join(base, 'repository')
  mkdirSync(repository)
  Bun.spawnSync(['git', 'init', '-q'], { cwd: repository })
  writeFileSync(join(repository, '.gitignore'), '*.log\n')
  const gitPlaces = { attachments: directory, workspace: repository, uploadedPaths: new Map<string, string>() }
  for (const [id, name] of [
    ['g1', 'brief [v2]*.pdf'],
    ['g3', 'notes.txt'],
    ['g4', 'notes.txt'],
  ])
    await saveAttachment(gitPlaces, { id, name, content: 'eA==', isUpload: true })
  await saveAttachment(gitPlaces, { id: 'g2', name: 'logo.png', content: 'eA==', replaces: 'logo.png' })
  writeFileSync(join(repository, 'uploads', 'debug.log'), 'x')
  const status = Bun.spawnSync(['git', 'status', '--porcelain', '--untracked-files=all'], { cwd: repository })
  expect(status.stdout.toString().split('\n').filter(Boolean).sort()).toEqual(['?? .gitignore', '?? logo.png'])
  expect(existsSync(join(repository, 'uploads', '.gitignore'))).toBe(false)
  const environment = { PATH: process.env.PATH ?? '' }
  const listed = (await visibleEntriesOf(repository, join(repository, 'uploads'), 'uploads', environment)).map(
    ({ path }) => path,
  )
  expect(listed.sort()).toEqual(['uploads/brief [v2]*.pdf', 'uploads/notes (2).txt', 'uploads/notes.txt'])
})

const savedPathIn = async (response: Response | undefined) =>
  String(((await response?.json()) as { path?: string } | undefined)?.path)

const piecesSaved = async (id: string, pieces: readonly string[], body: Record<string, unknown> = {}) => {
  let offset = 0
  const responses: Response[] = []
  for (const [index, piece] of pieces.entries()) {
    const content = Buffer.from(piece).toString('base64')
    const isLast = index === pieces.length - 1
    responses.push(await saveAttachment(places, { id, name: 'pieces.bin', content, offset, isLast, ...body }))
    offset += piece.length
  }
  return responses
}

test('an attachment sent in pieces is saved whole once its last piece arrives, as an attachment, an upload or a new version', async () => {
  const [first, last] = await piecesSaved('p-attachment', ['hello ', 'world'])
  expect(await first?.json()).toEqual({ received: 6 })
  const path = await savedPathIn(last)
  expect(path).toBe(join(directory, 'p-attachment', 'pieces.bin'))
  expect(await Bun.file(path).text()).toBe('hello world')
  const upload = await piecesSaved('p-upload', ['up', 'lo', 'ad'], { isUpload: true })
  expect(await Bun.file(await savedPathIn(upload.at(-1))).text()).toBe('upload')
  await piecesSaved('p-replace', ['new ', 'version'], { replaces: 'pieces/replaced.txt' })
  expect(await Bun.file(join(workspace, 'pieces', 'replaced.txt')).text()).toBe('new version')
  expect(readdirSync(join(directory, '.parts'))).toEqual([])
})

test('a piece that does not follow the ones received is refused, and a first piece starts the attachment over', async () => {
  const piece = (offset: number, content: string, isLast = false) =>
    saveAttachment(places, {
      id: 'p-order',
      name: 'order.txt',
      content: Buffer.from(content).toString('base64'),
      offset,
      isLast,
    })
  expect((await piece(3, 'late')).status).toBe(409)
  expect((await piece(0, 'abc')).status).toBe(200)
  expect((await piece(5, 'gap')).status).toBe(409)
  expect((await piece(0, 'xyz')).status).toBe(200)
  const last = await piece(3, '!', true)
  expect(await Bun.file(((await last.json()) as { path: string }).path).text()).toBe('xyz!')
})

test('an attachment whose pieces go over 100 MB is refused and its received pieces are removed', async () => {
  const response = await saveAttachment(places, {
    id: 'p-large',
    content: 'eA==',
    offset: maximumAttachmentBytes,
    isLast: true,
  })
  expect(response.status).toBe(413)
  expect(existsSync(join(directory, '.parts', 'p-large'))).toBe(false)
})

test.each([{ offset: -1 }, { offset: 1.5 }, { offset: '0' }, { isLast: 'yes' }])(
  'a piece with an offset that is not a whole number of bytes, or an unclear last flag, is refused: %p',
  async (body) => {
    expect((await saveAttachment(places, { id: 'p-bad', content: 'eA==', ...body })).status).toBe(400)
  },
)

test('an image saved in the workspace reaches the harness inline like one saved with the attachments', async () => {
  const { path = '' } = await saved({ name: 'inline.png', isUpload: true })
  expect(await promptBlocksOf(directories, [attachmentBlock(path, 'image/png')], everyCapability)).toEqual([
    { type: 'image', mimeType: 'image/png', data: Buffer.from('new').toString('base64') },
  ])
})
