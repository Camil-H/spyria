import type { FileHandle } from 'node:fs/promises'
import { crc32 } from 'node:zlib'
import { openRegularFile } from './workspace.ts'

export type ZipEntry = Readonly<{ name: string; file?: string; size: number; modifiedAt: Date }>

export const maximumZipEntries = 0xffff
const copyBytes = 1024 * 1024
const utf8NamesFlag = 0x0800
const versionNeeded = 20
const madeOnUnix = 3 << 8
const folderAttributes = ((0o40755 << 16) | 0x10) >>> 0
const fileAttributes = (0o100644 << 16) >>> 0
const earliestDosYear = 1980

export class FileChangedWhileZipped extends Error {}

const dosTimeOf = (at: Date) =>
  (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | Math.floor(at.getUTCSeconds() / 2)
const dosDateOf = (at: Date) =>
  at.getUTCFullYear() < earliestDosYear
    ? (1 << 5) | 1
    : ((at.getUTCFullYear() - earliestDosYear) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate()

type Written = ZipEntry & Readonly<{ nameBytes: Buffer; crc: number; offset: number }>

const localHeaderOf = ({ nameBytes, modifiedAt, crc, size }: Omit<Written, 'offset'>) => {
  const header = Buffer.alloc(30)
  header.writeUInt32LE(0x04034b50, 0)
  header.writeUInt16LE(versionNeeded, 4)
  header.writeUInt16LE(utf8NamesFlag, 6)
  header.writeUInt16LE(0, 8)
  header.writeUInt16LE(dosTimeOf(modifiedAt), 10)
  header.writeUInt16LE(dosDateOf(modifiedAt), 12)
  header.writeUInt32LE(crc, 14)
  header.writeUInt32LE(size, 18)
  header.writeUInt32LE(size, 22)
  header.writeUInt16LE(nameBytes.length, 26)
  header.writeUInt16LE(0, 28)
  return Buffer.concat([header, nameBytes])
}

const centralHeaderOf = ({ nameBytes, modifiedAt, crc, size, offset, file }: Written) => {
  const header = Buffer.alloc(46)
  header.writeUInt32LE(0x02014b50, 0)
  header.writeUInt16LE(madeOnUnix | versionNeeded, 4)
  header.writeUInt16LE(versionNeeded, 6)
  header.writeUInt16LE(utf8NamesFlag, 8)
  header.writeUInt16LE(0, 10)
  header.writeUInt16LE(dosTimeOf(modifiedAt), 12)
  header.writeUInt16LE(dosDateOf(modifiedAt), 14)
  header.writeUInt32LE(crc, 16)
  header.writeUInt32LE(size, 20)
  header.writeUInt32LE(size, 24)
  header.writeUInt16LE(nameBytes.length, 28)
  header.writeUInt32LE(file ? fileAttributes : folderAttributes, 38)
  header.writeUInt32LE(offset, 42)
  return Buffer.concat([header, nameBytes])
}

const endOfCentralDirectoryOf = (count: number, size: number, offset: number) => {
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(count, 8)
  end.writeUInt16LE(count, 10)
  end.writeUInt32LE(size, 12)
  end.writeUInt32LE(offset, 16)
  return end
}

const copiedWithCrc = async (target: FileHandle, position: number, { file, size }: ZipEntry) => {
  const source = await openRegularFile(file)
  if (!source) throw new FileChangedWhileZipped()
  try {
    const buffer = Buffer.alloc(copyBytes)
    let crc = 0
    for (let copied = 0; copied < size; ) {
      const { bytesRead } = await source.read(buffer, 0, Math.min(copyBytes, size - copied), copied)
      if (bytesRead === 0) throw new FileChangedWhileZipped()
      const chunk = buffer.subarray(0, bytesRead)
      crc = crc32(chunk, crc)
      await target.write(chunk, 0, bytesRead, position + copied)
      copied += bytesRead
    }
    return crc
  } finally {
    await source.close()
  }
}

export const writeZip = async (target: FileHandle, entries: readonly ZipEntry[]) => {
  const written: Written[] = []
  let position = 0
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name)
    const dataPosition = position + 30 + nameBytes.length
    const crc = entry.file ? await copiedWithCrc(target, dataPosition, entry) : 0
    const header = localHeaderOf({ ...entry, nameBytes, crc })
    await target.write(header, 0, header.length, position)
    written.push({ ...entry, nameBytes, crc, offset: position })
    position = dataPosition + entry.size
  }
  const centralDirectory = Buffer.concat(written.map(centralHeaderOf))
  const end = endOfCentralDirectoryOf(written.length, centralDirectory.length, position)
  await target.write(Buffer.concat([centralDirectory, end]), 0, centralDirectory.length + end.length, position)
  return position + centralDirectory.length + end.length
}
