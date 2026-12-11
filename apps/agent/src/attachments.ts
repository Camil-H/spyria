import { existsSync } from 'node:fs'
import { mkdir, open, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, posix, relative } from 'node:path'

export type PromptCapabilities = Readonly<{ image: boolean; audio: boolean }>
export type PromptBlock = { type?: string; text?: string; path?: string; mimeType?: string }
type SavedAttachment = { id?: unknown; name?: unknown; content?: unknown; replaces?: unknown; isUpload?: unknown }
type Directories = Readonly<{ attachments: string; workspace: string }>
type SavingPlaces = Directories & Readonly<{ uploadedPaths: Map<string, string> }>

export const noPromptCapabilities: PromptCapabilities = { image: false, audio: false }
export const maximumInlineImageBytes = 3_750_000
const maximumFileNameBytes = 255
export const maximumAttachmentBytes = 100 * 1024 * 1024
export const maximumRequestBodyBytes = Math.ceil((maximumAttachmentBytes * 4) / 3) + 1024 * 1024
const attachmentIdFormat = /^[\w-]{1,64}$/
const uploadsFolder = 'uploads'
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

const fileNameOf = (name: string) => {
  const fileName = basename(name.replaceAll('\\', '/')).replaceAll('\0', '')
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

const replacedFileOf = async (workspace: string, path: string, content: Buffer) => {
  const target = join(workspace, path)
  const folder = isReplaceablePath(path) ? await folderInsideOf(workspace, dirname(target)) : undefined
  if (!folder || (await stat(target).catch(() => undefined))?.isDirectory()) return undefined
  const temporary = join(folder, `.spyria-upload-${crypto.randomUUID()}`)
  await writeFile(temporary, content, { flag: 'wx' })
  await rename(temporary, target).catch(async (error: unknown) => {
    await rm(temporary, { force: true })
    throw error
  })
  return target
}

const keepOutOfGit = async (workspace: string, folder: string) => {
  if (!existsSync(join(workspace, '.git'))) return
  await writeFile(join(folder, '.gitignore'), '*\n', { flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error
  })
}

const candidateNameOf = (fileName: string, attempt: number) => {
  if (attempt === 1) return fileName
  const extension = extname(fileName)
  return `${fileName.slice(0, fileName.length - extension.length)} (${attempt})${extension}`
}

const uploadedFileOf = async (
  { workspace, uploadedPaths }: SavingPlaces,
  id: string,
  fileName: string,
  content: Buffer,
) => {
  const folder = await folderInsideOf(workspace, join(workspace, uploadsFolder))
  if (!folder) return undefined
  await keepOutOfGit(workspace, folder)
  const earlier = uploadedPaths.get(id)
  if (earlier) return replacedFileOf(workspace, relative(workspace, earlier), content)
  for (let attempt = 1; attempt <= maximumNameAttempts; attempt++) {
    const target = join(folder, fittedFileNameOf(candidateNameOf(fileName, attempt)))
    const handle = await open(target, 'wx').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST') return undefined
      throw error
    })
    if (!handle) continue
    try {
      await handle.writeFile(content)
      uploadedPaths.set(id, target)
      return target
    } finally {
      await handle.close()
    }
  }
  return undefined
}

const savedPathOf = async (
  places: SavingPlaces,
  { id, name, replaces, isUpload }: SavedAttachment & { id: string },
  content: Buffer,
) => {
  const fileName = fileNameOf(typeof name === 'string' ? name : '')
  if (typeof replaces === 'string') return replacedFileOf(places.workspace, replaces, content)
  if (isUpload === true) return uploadedFileOf(places, id, fileName, content)
  const path = join(places.attachments, id, fileName)
  await mkdir(dirname(path), { recursive: true })
  await Bun.write(path, content)
  return path
}

export const saveAttachment = async (places: SavingPlaces, attachment: SavedAttachment) => {
  const { id, content } = attachment
  if (typeof id !== 'string' || !attachmentIdFormat.test(id) || typeof content !== 'string')
    return Response.json({ error: 'The attachment needs an id and a content' }, { status: 400 })
  const path = await savedPathOf(places, { ...attachment, id }, Buffer.from(content, 'base64'))
  return path
    ? Response.json({ path })
    : Response.json({ error: 'The attachment cannot be saved at this path' }, { status: 400 })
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
