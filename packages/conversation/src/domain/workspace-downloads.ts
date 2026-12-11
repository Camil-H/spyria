import { attachmentNameOf } from './attachments.ts'

export const chatFileDownloadsPath = '/api/chat-file-downloads'
export const downloadChunkBytes = 4 * 1024 * 1024
export const secretOverlapBytes = 4096

export type DownloadFailure = 'missing' | 'too_large' | 'changed' | 'busy'
export type PreparedDownload = Readonly<{ token: string; name: string; size: number }>

export const chunkRangeOf = (start: number, size: number) => {
  const end = Math.min(size, start + downloadChunkBytes)
  const overlapStart = Math.max(0, start - secretOverlapBytes)
  return { start: overlapStart, end, skippedBytes: start - overlapStart }
}

export const downloadNameOf = (path: string, preparedName: string, chatName: string) =>
  attachmentNameOf(path === '' ? `${chatName.replaceAll(/[\\/\s]+/g, ' ').trim()}.zip` : preparedName)
