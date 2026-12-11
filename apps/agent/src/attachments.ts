import { constants, existsSync } from 'node:fs'
import { appendFile, copyFile, mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, posix, relative } from 'node:path'
import { excludedPatternOf } from './workspace.ts'

export type PromptCapabilities = Readonly<{ image: boolean; audio: boolean }>
export type PromptBlock = { type?: string; text?: string; path?: string; mimeType?: string }
type SavedAttachment = {
  id?: unknown
  name?: unknown
  content?: unknown
  offset?: unknown
  isLast?: unknown
  replaces?: unknown
  isUpload?: unknown
}
type Directories = Readonly<{ attachments: string; workspace: string }>
type SavingPlaces = Directories & Readonly<{ uploadedPaths: Map<string, string> }>

export const noPromptCapabilities: PromptCapabilities = { image: false, audio: false }
export const maximumInlineImageBytes = 3_750_000
const maximumFileNameBytes = 255
export const maximumAttachmentBytes = 100 * 1024 * 1024
const attachmentIdFormat = /^[\w-]{1,64}$/
const uploadsFolder = 'uploads'
const partsFolder = '.parts'
const maximumNameAttempts = 1000

export const promptCapabilitiesOf = (initialized: Record<string, unknown>): PromptCapabilities => {
  const declared = (initialized.agentCapabilities as { promptCapabilities?: Record<string, unknown> } | undefined)
    ?.promptCapabilities
  return { image: declared?.image === true, audio: declared?.audio === true }
}

const fittedFileNameOf = (fileName: string) => {
  const extension = extname(fileName)
  const stem = Array.from(fileName.slice(0, fileName.length - extension.length))
  while (stem.length > 0 && Buffer.byteLength(stem.join('') + extension) > maximumFileNameBytes) stem.pop()
  return stem.length > 0 ? stem.join('') + extension : 'file'
}

const isControlCharacter = /\p{Cc}/gu

const fileNameOf = (name: string) => {
  const fileName = basename(name.replaceAll('\\', '/')).replaceAll(isControlCharacter, '')
  return fileName === '' || fileName === '.' || fileName === '..' ? 'file' : fittedFileNameOf(fileName)
}

const isInside = (directory: string, path: string) => {
  const inside = relative(directory, path)
  return inside !== '' && !inside.startsWith('..') && !inside.startsWith('/')
}

export const isReplaceablePath = (path: string) => {
  const segments = path.split('/')
  return (
    path !== '' &&
    posix.normalize(path) === path &&
    !/[\\\0]/.test(path) &&
    segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..') &&
    segments[0] !== '.git'
  )
}

const nearestExistingOf = async (path: string): Promise<string> =>
  existsSync(path) ? realpath(path) : nearestExistingOf(dirname(path))

const folderInsideOf = async (workspace: string, folder: string) => {
  const root = await realpath(workspace)
  const isInsideRoot = (path: string) => path === root || isInside(root, path)
  if (!isInsideRoot(await nearestExistingOf(folder))) return undefined
  await mkdir(folder, { recursive: true })
  return isInsideRoot(await realpath(folder)) ? folder : undefined
}

const replacedFileOf = async (workspace: string, path: string, source: string) => {
  const target = join(workspace, path)
  const folder = isReplaceablePath(path) ? await folderInsideOf(workspace, dirname(target)) : undefined
  if (!folder || (await stat(target).catch(() => undefined))?.isDirectory()) return undefined
  const temporary = join(folder, `.spyria-upload-${crypto.randomUUID()}`)
  await copyFile(source, temporary, constants.COPYFILE_EXCL)
  await rename(temporary, target).catch(async (error: unknown) => {
    await rm(temporary, { force: true })
    throw error
  })
  return target
}

const keepOutOfGit = async (workspace: string, target: string) => {
  const gitFolder = join(workspace, '.git')
  if (!(await stat(gitFolder).catch(() => undefined))?.isDirectory()) return
  const excludeFile = join(gitFolder, 'info', 'exclude')
  const pattern = excludedPatternOf(relative(workspace, target))
  const excluded = await readFile(excludeFile, 'utf8').catch(() => '')
  if (excluded.split('\n').includes(pattern)) return
  await mkdir(dirname(excludeFile), { recursive: true })
  await appendFile(excludeFile, `${excluded === '' || excluded.endsWith('\n') ? '' : '\n'}${pattern}\n`)
}

const candidateNameOf = (fileName: string, attempt: number) => {
  if (attempt === 1) return fileName
  const extension = extname(fileName)
  return `${fileName.slice(0, fileName.length - extension.length)} (${attempt})${extension}`
}

const copiedUnderFreeNameOf = async (source: string, folder: string, fileName: string) => {
  for (let attempt = 1; attempt <= maximumNameAttempts; attempt++) {
    const target = join(folder, fittedFileNameOf(candidateNameOf(fileName, attempt)))
    const isCopied = await copyFile(source, target, constants.COPYFILE_EXCL).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'EEXIST') return false
        throw error
      },
    )
    if (isCopied) return target
  }
  return undefined
}

const uploadedFileOf = async (
  { workspace, uploadedPaths }: SavingPlaces,
  id: string,
  fileName: string,
  source: string,
) => {
  const earlier = uploadedPaths.get(id)
  if (earlier) return replacedFileOf(workspace, relative(workspace, earlier), source)
  const folder = await folderInsideOf(workspace, join(workspace, uploadsFolder))
  const target = folder && (await copiedUnderFreeNameOf(source, folder, fileName))
  if (!target) return undefined
  await keepOutOfGit(workspace, target)
  uploadedPaths.set(id, target)
  return target
}

const savedPathOf = async (
  places: SavingPlaces,
  { id, name, replaces, isUpload }: SavedAttachment & { id: string },
  source: string,
) => {
  const fileName = fileNameOf(typeof name === 'string' ? name : '')
  if (typeof replaces === 'string') return replacedFileOf(places.workspace, replaces, source)
  if (isUpload === true) return uploadedFileOf(places, id, fileName, source)
  const path = join(places.attachments, id, fileName)
  await mkdir(dirname(path), { recursive: true })
  await rename(source, path)
  return path
}

const receivedPieceOf = async (partFile: string, offset: number, bytes: Buffer) => {
  if (offset === 0) {
    await mkdir(dirname(partFile), { recursive: true })
    await writeFile(partFile, bytes)
    return true
  }
  if ((await stat(partFile).catch(() => undefined))?.size !== offset) return false
  const handle = await open(partFile, 'r+')
  try {
    await handle.write(bytes, 0, bytes.length, offset)
    return true
  } finally {
    await handle.close()
  }
}

const pieceOf = ({ id, content, offset = 0, isLast = true }: SavedAttachment) =>
  typeof id === 'string' &&
  attachmentIdFormat.test(id) &&
  typeof content === 'string' &&
  Number.isSafeInteger(offset) &&
  typeof offset === 'number' &&
  offset >= 0 &&
  typeof isLast === 'boolean'
    ? { id, bytes: Buffer.from(content, 'base64'), offset, isLast }
    : undefined

export const saveAttachment = async (places: SavingPlaces, attachment: SavedAttachment) => {
  const piece = pieceOf(attachment)
  if (!piece) return Response.json({ error: 'The attachment needs an id and a content' }, { status: 400 })
  const { id, bytes, offset, isLast } = piece
  const partFile = join(places.attachments, partsFolder, id)
  if (offset + bytes.length > maximumAttachmentBytes) {
    await rm(partFile, { force: true })
    return Response.json({ error: 'The attachment is over 100 MB' }, { status: 413 })
  }
  if (!(await receivedPieceOf(partFile, offset, bytes)))
    return Response.json({ error: 'This piece does not follow the ones received' }, { status: 409 })
  if (!isLast) return Response.json({ received: offset + bytes.length })
  try {
    const path = await savedPathOf(places, { ...attachment, id }, partFile)
    return path
      ? Response.json({ path })
      : Response.json({ error: 'The attachment cannot be saved at this path' }, { status: 400 })
  } finally {
    await rm(partFile, { force: true })
  }
}

const inlineBlockOf = async (
  directories: Directories,
  { path = '', mimeType = '' }: PromptBlock,
  capabilities: PromptCapabilities,
) => {
  if (!isInside(directories.attachments, path) && !isInside(directories.workspace, path)) return undefined
  const isImage = mimeType.startsWith('image/') && capabilities.image
  const isAudio = mimeType.startsWith('audio/') && capabilities.audio
  if (!isImage && !isAudio) return undefined
  const size = (await stat(path).catch(() => undefined))?.size
  if (size === undefined || (isImage && size > maximumInlineImageBytes)) return undefined
  return {
    type: isImage ? 'image' : 'audio',
    mimeType,
    data: Buffer.from(await Bun.file(path).arrayBuffer()).toString('base64'),
  }
}

export const promptBlocksOf = async (
  directories: Directories,
  content: readonly PromptBlock[],
  capabilities: PromptCapabilities,
) => {
  const texts = content.filter((block) => block.type === 'text').map(({ text }) => ({ type: 'text', text }))
  const inlined = await Promise.all(
    content
      .filter((block) => block.type === 'attachment')
      .map((block) => inlineBlockOf(directories, block, capabilities)),
  )
  return [...texts, ...inlined.filter((block) => block !== undefined)]
}
