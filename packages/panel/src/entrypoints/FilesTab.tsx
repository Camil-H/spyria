import type { ChatId, WorkspaceId } from '@spyria/kernel'
import { buttonClass, focusRing, iconButtonClass, smallGhostButtonClass, useNotify } from '@spyria/ui'
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Download,
  FileAudio,
  FileImage,
  FileText,
  FileVideo,
  FolderTree,
  type LucideIcon,
  File as PlainFile,
  RefreshCw,
} from 'lucide-react'
import { type DragEvent, Suspense, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  type ChangedFile,
  changedFilesOf,
  changeMarkOf,
  codeFenceOf,
  type FileKind,
  fileKindOf,
  isPreviewable,
  type TreeEntry,
  treeEntriesOf,
} from '../domain/workspace.ts'
import { EmptyState } from './EmptyState.tsx'
import { usePanelCommands } from './providers.tsx'
import type { TabProps } from './TabProps.ts'
import { emptyClass } from './ui.ts'
import { useWorkspaceReading } from './useWorkspaceReading.ts'
import { WorkspaceStatus } from './WorkspaceStatus.tsx'

type DownloadPath = (path: string) => void
type TreeProps = {
  workspaceId: WorkspaceId
  chatId: ChatId
  changes: readonly ChangedFile[]
  onOpen: (path: string) => void
  onDownload: DownloadPath
  expandedPaths: ReadonlySet<string>
  onToggle: (path: string) => void
}

const markLetters: Record<string, string> = { Added: 'A', Modified: 'M', Deleted: 'D', 'Contains changes': '•' }
const rowClass = `flex min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-md px-1 py-0.5 text-left hover:bg-hover ${focusRing}`
const revealedOnHoverClass = 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
const kindIcons: Record<FileKind, LucideIcon> = {
  image: FileImage,
  video: FileVideo,
  audio: FileAudio,
  document: FileText,
  other: PlainFile,
}

const useDownload = (workspaceId: WorkspaceId, chatId: ChatId): DownloadPath => {
  const { downloadWorkspaceFiles } = usePanelCommands()
  const notify = useNotify()
  return (path) =>
    downloadWorkspaceFiles({
      workspaceId,
      chatId,
      path,
      onRefused: (text) => notify({ isRefused: true, text: `Not downloaded: ${text}` }),
    })
}

const ChangeMark = ({ mark }: { mark: string | undefined }) =>
  mark ? (
    <span role="img" aria-label={mark} title={mark} className="ml-auto font-mono text-xs text-accent">
      {markLetters[mark]}
    </span>
  ) : null

const DownloadButton = ({ label, onClick, className }: { label: string; onClick: () => void; className: string }) => (
  <button
    type="button"
    aria-label={label}
    title={label}
    onClick={onClick}
    className={`${iconButtonClass} ${className}`}
  >
    <Download aria-hidden size={14} />
  </button>
)

const TreeItem = ({ entry, isLive, ...tree }: TreeProps & { entry: TreeEntry; isLive: boolean }) => {
  const isExpanded = tree.expandedPaths.has(entry.path)
  const mark = changeMarkOf(entry, tree.changes)
  if (!entry.isFolder) {
    const KindIcon = kindIcons[fileKindOf(entry.name)]
    return (
      <li className="group flex items-center gap-1">
        <button type="button" onClick={() => tree.onOpen(entry.path)} className={rowClass}>
          <KindIcon aria-hidden size={14} className="shrink-0 text-muted" />
          <span className="truncate">{entry.name}</span>
          <ChangeMark mark={mark} />
        </button>
        {isLive && (
          <DownloadButton
            label={`Download ${entry.name}`}
            onClick={() => tree.onDownload(entry.path)}
            className={`${revealedOnHoverClass} pointer-coarse:hidden`}
          />
        )}
      </li>
    )
  }
  const Chevron = isExpanded ? ChevronDown : ChevronRight
  return (
    <li>
      <div className="group flex items-center gap-1">
        <button type="button" aria-expanded={isExpanded} onClick={() => tree.onToggle(entry.path)} className={rowClass}>
          <Chevron aria-hidden size={14} className="shrink-0" />
          <span className="truncate">{entry.name}</span>
          <ChangeMark mark={mark} />
        </button>
        {isLive && (
          <DownloadButton
            label={`Download ${entry.name} as a zip`}
            onClick={() => tree.onDownload(entry.path)}
            className={`${revealedOnHoverClass} pointer-coarse:opacity-100`}
          />
        )}
      </div>
      {isExpanded && (
        <div className="ml-4">
          <TreeLevel path={entry.path} {...tree} />
        </div>
      )}
    </li>
  )
}

const TreeLevel = ({ path, ...tree }: TreeProps & { path: string }) => {
  const { reading } = useWorkspaceReading(tree.workspaceId, tree.chatId, 'tree', path)
  const entries = treeEntriesOf(reading)
  if (!reading) return null
  if (entries.length === 0 && path === '')
    return (
      <EmptyState Icon={FolderTree} title="No files" hint="The runtime's workspace shows here once the agent starts." />
    )
  if (entries.length === 0) return <p className={emptyClass}>Empty folder</p>
  return (
    <>
      <ul className="flex flex-col text-sm">
        {entries.map((entry) => (
          <TreeItem key={entry.path} entry={entry} isLive={reading.isLive} {...tree} />
        ))}
      </ul>
      {reading.truncated === true && <p className={emptyClass}>Listing truncated</p>}
    </>
  )
}

const DownloadAll = ({ workspaceId, chatId, actionsSlot, onDownload }: TabProps & { onDownload: DownloadPath }) => {
  const { reading } = useWorkspaceReading(workspaceId, chatId, 'tree', '')
  if (!actionsSlot || !reading?.isLive || treeEntriesOf(reading).length === 0) return null
  return createPortal(
    <button
      type="button"
      onClick={() => onDownload('')}
      className={`inline-flex items-center gap-1.5 ${smallGhostButtonClass}`}
    >
      <Download aria-hidden size={14} />
      Download all
    </button>,
    actionsSlot,
  )
}

const NoPreview = ({ path, onDownload }: { path: string; onDownload: DownloadPath }) => (
  <div className="flex flex-col items-start gap-3 rounded-lg border border-line p-4 text-sm">
    <p className="text-muted">This file can't be shown here. Download it to open it on your computer.</p>
    <button
      type="button"
      onClick={() => onDownload(path)}
      className={`inline-flex items-center gap-1.5 ${buttonClass}`}
    >
      <Download aria-hidden size={16} />
      Download
    </button>
  </div>
)

const TextFile = ({
  workspaceId,
  chatId,
  path,
  Markdown,
  onDownload,
}: TabProps & { path: string; onDownload: DownloadPath }) => {
  const { reading } = useWorkspaceReading(workspaceId, chatId, 'file', path)
  if (!reading) return null
  if (typeof reading.content !== 'string') return <p className={emptyClass}>This file cannot be read now</p>
  if (reading.isBinary === true) return <NoPreview path={path} onDownload={onDownload} />
  return (
    <>
      <Suspense fallback={<pre className="text-xs whitespace-pre-wrap">{reading.content}</pre>}>
        <Markdown text={codeFenceOf(path, reading.content)} />
      </Suspense>
      {reading.truncated === true && <p className={emptyClass}>File truncated</p>}
    </>
  )
}

const OpenedFile = ({
  path,
  onClose,
  onDownload,
  ...props
}: TabProps & { path: string; onClose: () => void; onDownload: DownloadPath }) => {
  const { chatId, FilePreview, onNewVersion } = props
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [isDraggingFile, setIsDraggingFile] = useState(false)
  const name = path.split('/').at(-1) ?? path
  const sendNewVersion = (file: File | undefined) => {
    if (file) onNewVersion(path, file)
  }
  const dragOver = (event: DragEvent) => {
    if (!event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    setIsDraggingFile(true)
  }
  const drop = (event: DragEvent) => {
    setIsDraggingFile(false)
    if (event.dataTransfer.files.length === 0) return
    event.preventDefault()
    sendNewVersion(event.dataTransfer.files[0])
  }
  return (
    <section
      aria-label={path}
      data-dragging-file={isDraggingFile || undefined}
      onDragOver={dragOver}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setIsDraggingFile(false)
      }}
      onDrop={drop}
      className="relative flex flex-col gap-2 rounded-md data-[dragging-file]:outline-2 data-[dragging-file]:outline-focus data-[dragging-file]:outline-dashed"
    >
      <button
        type="button"
        onClick={onClose}
        className={`flex items-center gap-1 self-start rounded-md px-1 text-sm text-muted hover:text-ink ${focusRing}`}
      >
        <ArrowLeft aria-hidden size={14} />
        All files
      </button>
      <div className="flex items-start gap-1">
        <h2 className="mr-auto min-w-0 break-all py-1.5 font-mono text-xs">{path}</h2>
        <DownloadButton label={`Download ${name}`} onClick={() => onDownload(path)} className="shrink-0" />
        <button
          type="button"
          aria-label={`Send a new version of ${name}`}
          title="Send a new version in the chat"
          onClick={() => fileInputRef.current?.click()}
          className={`shrink-0 ${iconButtonClass}`}
        >
          <RefreshCw aria-hidden size={14} />
        </button>
        <input
          ref={fileInputRef}
          type="file"
          hidden
          onChange={(event) => {
            sendNewVersion(event.target.files?.[0])
            event.target.value = ''
          }}
        />
      </div>
      {isDraggingFile && <p className="text-sm text-muted">Drop to send it as the new version of {name}</p>}
      {isPreviewable(path) ? (
        <FilePreview key={path} chatId={chatId} path={path} />
      ) : (
        <TextFile {...props} path={path} onDownload={onDownload} />
      )}
    </section>
  )
}

export const FilesTab = (props: TabProps) => {
  const { workspaceId, chatId } = props
  const [openedPath, setOpenedPath] = useState<string | null>(null)
  const [expandedPaths, setExpandedPaths] = useState<ReadonlySet<string>>(new Set())
  const toggle = (path: string) =>
    setExpandedPaths((expanded) =>
      expanded.has(path) ? new Set([...expanded].filter((kept) => kept !== path)) : new Set([...expanded, path]),
    )
  const { reading } = useWorkspaceReading(workspaceId, chatId, 'changes')
  const changes = changedFilesOf(reading?.files)
  const download = useDownload(workspaceId, chatId)
  return (
    <>
      <WorkspaceStatus workspaceId={workspaceId} chatId={chatId} />
      {openedPath === null ? (
        <>
          <DownloadAll {...props} onDownload={download} />
          <TreeLevel
            path=""
            workspaceId={workspaceId}
            chatId={chatId}
            changes={changes}
            onOpen={setOpenedPath}
            onDownload={download}
            expandedPaths={expandedPaths}
            onToggle={toggle}
          />
        </>
      ) : (
        <OpenedFile {...props} path={openedPath} onClose={() => setOpenedPath(null)} onDownload={download} />
      )}
    </>
  )
}
