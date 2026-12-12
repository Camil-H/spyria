import { mkdtemp, open, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, posix } from 'node:path'
import { insideWorkspace, openRegularFile, visibleEntriesOf } from './workspace.ts'
import { FileChangedWhileZipped, maximumZipEntries, writeZip, type ZipEntry } from './zip.ts'

export const maximumDownloadBytes = 2 * 1024 * 1024 * 1024
export const maximumDownloadChunkBytes = 5 * 1024 * 1024
const keptMilliseconds = 15 * 60_000
const idleZipMilliseconds = 5 * 60_000
const sweepMilliseconds = 60_000
const maximumKeptZips = 3
const tokenFormat = /^[0-9a-f-]{36}$/

type Prepared = { file: string; size: number; zipDirectory?: string; lastReadAt: number }
type Environment = () => Record<string, string>
export type DownloadFailure = 'missing' | 'too_large' | 'changed' | 'busy'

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
  const idleFor = (milliseconds: number) =>
    [...prepared].filter(([, { lastReadAt }]) => now() - lastReadAt > milliseconds).map(([token]) => token)
  const forgetStale = () => Promise.all(idleFor(keptMilliseconds).map(forget))
  let zipsBeingWritten = 0
  const zipCount = () => [...prepared.values()].filter(({ zipDirectory }) => zipDirectory).length + zipsBeingWritten
  const claimedZipRoom = () => {
    if (zipCount() >= maximumKeptZips) return false
    zipsBeingWritten += 1
    return true
  }
  const hasClaimedZipRoom = async () => {
    if (claimedZipRoom()) return true
    const idleZips = idleFor(idleZipMilliseconds).filter((token) => prepared.get(token)?.zipDirectory)
    await Promise.all(idleZips.map(forget))
    return claimedZipRoom()
  }
  const sweep = setInterval(() => void forgetStale(), sweepMilliseconds)
  sweep.unref()
  const kept = (download: Omit<Prepared, 'lastReadAt'>, name: string) => {
    const token = crypto.randomUUID()
    prepared.set(token, { ...download, lastReadAt: now() })
    return { token, name, size: download.size }
  }
  const writtenZip = async (name: string, entries: readonly ZipEntry[]) => {
    const zipDirectory = await mkdtemp(join(tmpdir(), 'spyria-download-'))
    const file = join(zipDirectory, `${name}.zip`)
    try {
      const handle = await open(file, 'wx')
      const size = await writeZip(handle, entries).finally(() => handle.close())
      return { file, size, zipDirectory }
    } catch (error) {
      await rm(zipDirectory, { recursive: true, force: true })
      throw error
    }
  }
  const zipped = async (directory: string, path: string) => {
    const name = basename(path) || 'files'
    const entries = await zipEntriesOf(root, directory, path, path === '' ? '' : name, environment)
    await forgetStale()
    if (!(await hasClaimedZipRoom())) return { failure: 'busy' satisfies DownloadFailure }
    const zip = await writtenZip(name, entries).finally(() => {
      zipsBeingWritten -= 1
    })
    return kept(zip, `${name}.zip`)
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
    if (!download || !isRange || start >= download.size) return undefined
    download.lastReadAt = now()
    const handle = await openRegularFile(download.file)
    if (!handle) return undefined
    const length = Math.min(end, download.size) - start
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, start)
      if (start + length === download.size) await forget(token)
      return bytesRead === length ? { content: buffer.toString('base64') } : undefined
    } finally {
      await handle.close()
    }
  }
  const forgetDownload = async ({ token }: { token?: unknown }) => {
    if (typeof token === 'string' && tokenFormat.test(token)) await forget(token)
    return {}
  }
  const stop = () => {
    clearInterval(sweep)
    return Promise.all([...prepared.keys()].map(forget))
  }
  return { prepare, chunk, forget: forgetDownload, stop }
}
