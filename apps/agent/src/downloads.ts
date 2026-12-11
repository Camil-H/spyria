import { mkdtemp, open, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, posix } from 'node:path'
import { insideWorkspace, openRegularFile, visibleEntriesOf } from './workspace.ts'
import { FileChangedWhileZipped, maximumZipEntries, writeZip, type ZipEntry } from './zip.ts'

export const maximumDownloadBytes = 2 * 1024 * 1024 * 1024
export const maximumDownloadChunkBytes = 5 * 1024 * 1024
const keptMilliseconds = 15 * 60_000
const maximumKeptZips = 3
const tokenFormat = /^[0-9a-f-]{36}$/

type Prepared = { file: string; size: number; zipDirectory?: string; lastReadAt: number }
type Environment = () => Record<string, string>
export type DownloadFailure = 'missing' | 'too_large' | 'changed'

class FolderTooLarge extends Error {}

const zipEntriesOf = async (root: string, directory: string, path: string, prefix: string, env: Environment) => {
  const entries: ZipEntry[] = []
  let totalBytes = 0
  const visit = async (folder: string, folderPath: string, zipPath: string) => {
    for (const { entry, path: entryPath } of await visibleEntriesOf(root, folder, folderPath, env())) {
      const file = join(folder, entry.name)
      const name = posix.join(zipPath, entry.name)
      if (entry.isDirectory()) {
        entries.push({ name: `${name}/`, size: 0, modifiedAt: (await stat(file)).mtime })
        await visit(file, entryPath, name)
      } else if (entry.isFile()) {
        const { size, mtime } = await stat(file)
        totalBytes += size
        entries.push({ name, file, size, modifiedAt: mtime })
      }
      if (totalBytes > maximumDownloadBytes || entries.length > maximumZipEntries) throw new FolderTooLarge()
    }
  }
  await visit(directory, path, prefix)
  return entries
}

export const createDownloads = (root: string, environment: Environment, now = Date.now) => {
  const prepared = new Map<string, Prepared>()
  const forget = async (token: string) => {
    const download = prepared.get(token)
    prepared.delete(token)
    if (download?.zipDirectory) await rm(download.zipDirectory, { recursive: true, force: true })
  }
  const forgetStale = async () => {
    const stale = [...prepared].filter(([, { lastReadAt }]) => now() - lastReadAt > keptMilliseconds)
    const zips = [...prepared].filter(([, { zipDirectory }]) => zipDirectory)
    const overflow = zips.sort(([, first], [, second]) => first.lastReadAt - second.lastReadAt)
    await Promise.all(
      [...stale, ...overflow.slice(0, Math.max(0, zips.length - maximumKeptZips + 1))].map(([token]) => forget(token)),
    )
  }
  const kept = (download: Omit<Prepared, 'lastReadAt'>, name: string) => {
    const token = crypto.randomUUID()
    prepared.set(token, { ...download, lastReadAt: now() })
    return { token, name, size: download.size }
  }
  const zipped = async (directory: string, path: string) => {
    const name = basename(path) || 'files'
    const entries = await zipEntriesOf(root, directory, path, path === '' ? '' : name, environment)
    await forgetStale()
    const zipDirectory = await mkdtemp(join(tmpdir(), 'spyria-download-'))
    const file = join(zipDirectory, `${name}.zip`)
    const handle = await open(file, 'wx')
    try {
      const size = await writeZip(handle, entries)
      return kept({ file, size, zipDirectory }, `${name}.zip`)
    } catch (error) {
      await rm(zipDirectory, { recursive: true, force: true })
      throw error
    } finally {
      await handle.close()
    }
  }
  const prepare = async ({ path }: { path?: unknown }) => {
    const resolved = typeof path === 'string' ? await insideWorkspace(root, path) : undefined
    const stats = resolved && (await stat(resolved).catch(() => undefined))
    if (typeof path !== 'string' || !resolved || !stats) return { failure: 'missing' satisfies DownloadFailure }
    if (stats.isFile() && stats.size > maximumDownloadBytes) return { failure: 'too_large' satisfies DownloadFailure }
    if (stats.isFile()) {
      await forgetStale()
      return kept({ file: resolved, size: stats.size }, basename(resolved))
    }
    if (!stats.isDirectory()) return { failure: 'missing' satisfies DownloadFailure }
    return zipped(resolved, path).catch((error: unknown) => {
      if (error instanceof FolderTooLarge) return { failure: 'too_large' satisfies DownloadFailure }
      if (error instanceof FileChangedWhileZipped) return { failure: 'changed' satisfies DownloadFailure }
      throw error
    })
  }
  const chunk = async (parameters: URLSearchParams) => {
    const token = parameters.get('token') ?? ''
    const start = Number(parameters.get('start'))
    const end = Number(parameters.get('end'))
    const download = tokenFormat.test(token) ? prepared.get(token) : undefined
    const isRange =
      Number.isSafeInteger(start) &&
      Number.isSafeInteger(end) &&
      start >= 0 &&
      start < end &&
      end - start <= maximumDownloadChunkBytes
    if (!download || !isRange || end > download.size) return undefined
    download.lastReadAt = now()
    const handle = await openRegularFile(download.file)
    if (!handle) return undefined
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(end - start), 0, end - start, start)
      if (end === download.size) await forget(token)
      return bytesRead === end - start ? { content: buffer.toString('base64') } : undefined
    } finally {
      await handle.close()
    }
  }
  return { prepare, chunk, forgetAll: () => Promise.all([...prepared.keys()].map(forget)) }
}
