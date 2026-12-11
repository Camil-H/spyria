import { Content, Portal, Provider, Root, Trigger } from '@radix-ui/react-tooltip'
import { useQuery, useStore } from '@spyria/db/react'
import type { ChatId, MessageId, WorkspaceId } from '@spyria/kernel'
import { useSession } from '@spyria/session'
import { ErrorMessage, focusRing, narrowScreenQuery, tooltipClass, useGuardedAction } from '@spyria/ui'
import { ArrowUp, Paperclip, Reply, X } from 'lucide-react'
import {
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  use,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import {
  type Attachment,
  fileSizeOf,
  maximumAttachmentBytes,
  maximumAttachmentsPerMessage,
} from '../domain/attachments.ts'
import { mentionCandidatesOf, mentionQueryAt, mentionTextOf } from '../domain/mentions.ts'
import { getDraft } from '../queries/get-draft.ts'
import { getLastSentText } from '../queries/get-last-sent-text.ts'
import { getMentionableNames } from '../queries/get-mentionable-names.ts'
import {
  continuedList,
  formattedText,
  formattingOfKey,
  indentedList,
  linkedPaste,
  type TextEdit,
} from './composer-formatting.ts'
import { type MarkdownStyle, styledRunsOf } from './composer-markdown.ts'
import { type ComposerQuote, NewVersionInboxContext, useConversationCommands } from './providers.tsx'

const isBlank = (text: string) => text.trim() === ''
const isApplePlatform = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent)
const sendKeyLabel = isApplePlatform ? '⌘↵' : 'Ctrl+Enter'
const iconButtonClass = `rounded-full p-2 pointer-coarse:p-3 disabled:cursor-not-allowed disabled:opacity-40 ${focusRing}`

type PendingAttachment = Readonly<{
  key: string
  name: string
  replaces?: string | undefined
  attachment?: Attachment
  failure?: string
}>
type FileToAttach = Readonly<{ file: File; replaces?: string | undefined }>

const selectionOf = (textarea: HTMLTextAreaElement) => ({
  text: textarea.value,
  start: textarea.selectionStart,
  end: textarea.selectionEnd,
})

const insertKeepingUndo = (textarea: HTMLTextAreaElement, edit: TextEdit, onUnsupported: (text: string) => void) => {
  textarea.setSelectionRange(edit.start, edit.end)
  const isNothingToChange = edit.insert === '' && edit.start === edit.end
  const isInserted =
    isNothingToChange ||
    (edit.insert === '' ? document.execCommand('delete') : document.execCommand('insertText', false, edit.insert))
  if (!isInserted) {
    textarea.setRangeText(edit.insert, edit.start, edit.end)
    onUnsupported(textarea.value)
  }
  textarea.setSelectionRange(edit.selectStart, edit.selectEnd)
}

const composerTextClass =
  'max-h-40 px-2 py-1.5 text-sm leading-5 pointer-coarse:text-input pointer-coarse:leading-6 wrap-break-word whitespace-pre-wrap [font-kerning:none] [font-variant-ligatures:none] [scrollbar-gutter:stable]'
const colourByPrecedence: readonly (readonly [MarkdownStyle, string])[] = [
  ['marker', 'text-muted'],
  ['code', 'text-code-title'],
  ['link', 'text-link'],
  ['quote', 'text-muted'],
]
const shapeOfStyle: Partial<Record<MarkdownStyle, string>> = {
  strong: 'font-stroked',
  heading: 'font-stroked',
  emphasis: 'italic',
  underline: 'underline',
  strike: 'line-through',
}

const classOfRun = (styles: readonly MarkdownStyle[]) =>
  [colourByPrecedence.find(([style]) => styles.includes(style))?.[1], ...styles.map((style) => shapeOfStyle[style])]
    .filter(Boolean)
    .join(' ')

const StyledMarkdown = ({ ref, text }: { ref: Ref<HTMLDivElement>; text: string }) => (
  <div
    ref={ref}
    aria-hidden
    className={`${composerTextClass} pointer-events-none absolute inset-0 overflow-hidden text-ink`}
  >
    {styledRunsOf(text).map(({ start, text: run, styles }) => (
      <span key={start} className={classOfRun(styles)}>
        {run}
      </span>
    ))}{' '}
  </div>
)

const messageOf = (error: unknown) => (error instanceof Error ? error.message : 'Not uploaded')

const Shortcut = ({ label, children }: { label: string; children: ReactNode }) => (
  <Root>
    {children}
    <Portal>
      <Content sideOffset={6} className={tooltipClass}>
        {label}
      </Content>
    </Portal>
  </Root>
)

const MentionList = ({
  id,
  names,
  highlighted,
  onChoose,
}: {
  id: string
  names: readonly string[]
  highlighted: number
  onChoose: (name: string) => void
}) => (
  <div
    id={id}
    role="listbox"
    aria-label="Members to mention"
    className="absolute bottom-full left-0 z-10 mb-1 flex w-64 max-w-full flex-col rounded-lg border border-line bg-raised py-1 shadow-lg"
  >
    {names.map((name, index) => (
      <div
        key={name}
        id={`${id}-${index}`}
        role="option"
        tabIndex={-1}
        aria-selected={index === highlighted}
        onMouseDown={(event) => {
          event.preventDefault()
          onChoose(name)
        }}
        className="cursor-pointer truncate px-3 py-1 text-sm hover:bg-hover aria-selected:bg-selected"
      >
        {name}
      </div>
    ))}
  </div>
)

const PendingAttachments = ({
  pending,
  onRemove,
}: {
  pending: readonly PendingAttachment[]
  onRemove: (key: string) => void
}) => (
  <ul aria-label="Files to send" className="flex flex-wrap gap-1 px-2 pt-2">
    {pending.map(({ key, name, replaces, attachment, failure }) => (
      <li
        key={key}
        className="flex max-w-full items-center gap-1.5 rounded-md border border-line bg-app py-0.5 pr-0.5 pl-2 text-xs"
      >
        <span className="max-w-40 shrink-0 truncate">{name}</span>
        {replaces && (
          <span className="min-w-0 truncate text-muted" title={replaces}>
            new version of {replaces}
          </span>
        )}
        <span className="min-w-0 truncate text-muted" title={failure} role={failure ? 'alert' : undefined}>
          {failure ?? (attachment ? fileSizeOf(attachment.size) : 'Uploading…')}
        </span>
        <button
          type="button"
          aria-label={`Remove ${name}`}
          onClick={() => onRemove(key)}
          className={`rounded p-0.5 text-muted hover:bg-hover hover:text-ink ${focusRing}`}
        >
          <X aria-hidden size={12} />
        </button>
      </li>
    ))}
  </ul>
)

const QuoteBar = ({ quote, onCancel }: { quote: ComposerQuote; onCancel: () => void }) => (
  <div className="flex items-center gap-2 border-b border-line py-1.5 pr-1.5 pl-3 text-xs">
    <Reply aria-hidden size={14} className="shrink-0 text-muted" />
    <p className="min-w-0 flex-1 truncate">
      <span className="font-medium">Replying to {quote.authorName}</span>{' '}
      <span className="text-muted">{quote.body}</span>
    </p>
    <button
      type="button"
      aria-label="Cancel reply"
      onClick={onCancel}
      className={`rounded p-0.5 text-muted hover:bg-hover hover:text-ink ${focusRing}`}
    >
      <X aria-hidden size={14} />
    </button>
  </div>
)

export const Composer = ({
  workspaceId,
  chatId,
  threadRootId,
  quote = null,
  onQuoteChange,
  isBlocked,
  blockedNotice,
  aboveBox,
  bottomBar,
}: {
  workspaceId: WorkspaceId
  chatId: ChatId
  threadRootId?: MessageId
  quote?: ComposerQuote | null
  onQuoteChange?: (quote: ComposerQuote | null) => void
  isBlocked: boolean
  blockedNotice: ReactNode
  aboveBox?: ReactNode
  bottomBar?: ReactNode
}) => {
  const commands = useConversationCommands()
  const { memberId } = useSession()
  const store = useStore()
  const [text, setText] = useState(() =>
    threadRootId ? '' : getDraft(workspaceId, chatId, memberId)(store.readDrafts()),
  )
  const [pending, setPending] = useState<readonly PendingAttachment[]>([])
  const [isDraggingFiles, setIsDraggingFiles] = useState(false)
  const latestText = useRef(text)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const styledTextRef = useRef<HTMLDivElement>(null)
  const sending = useGuardedAction()
  const mentionListId = useId()
  const mentionNames = useQuery(getMentionableNames, workspaceId)
  const lastSentText = useQuery(getLastSentText, workspaceId, chatId, memberId, threadRootId ?? null)
  const [caret, setCaret] = useState<number>()
  const [dismissedMentionStart, setDismissedMentionStart] = useState<number>()
  const [highlightedMention, setHighlightedMention] = useState(0)
  const mentionQuery = caret === undefined ? undefined : mentionQueryAt(text, caret)
  const mentionCandidates =
    mentionQuery && mentionQuery.start !== dismissedMentionStart
      ? mentionCandidatesOf(mentionNames, mentionQuery.query)
      : []
  const highlighted = Math.min(highlightedMention, mentionCandidates.length - 1)
  useEffect(() => {
    if (!matchMedia(narrowScreenQuery).matches) textareaRef.current?.focus()
    if (threadRootId) return
    const saveLatestText = () => commands.saveDraft({ workspaceId, chatId, text: latestText.current })
    document.addEventListener('visibilitychange', saveLatestText)
    return () => {
      document.removeEventListener('visibilitychange', saveLatestText)
      saveLatestText()
    }
  }, [commands, workspaceId, chatId, threadRootId])
  const quotedMessageId = quote?.id
  useEffect(() => {
    if (quotedMessageId) textareaRef.current?.focus()
  }, [quotedMessageId])
  const readyAttachments = pending.flatMap(({ attachment }) => (attachment ? [attachment] : []))
  const isUploading = pending.some(({ attachment, failure }) => !attachment && !failure)
  const isUnsendable = (isBlank(text) && readyAttachments.length === 0) || isBlocked || isUploading
  const change = (nextText: string) => {
    if (!threadRootId && isBlank(nextText) !== isBlank(latestText.current))
      commands.saveDraft({ workspaceId, chatId, text: nextText })
    latestText.current = nextText
    setText(nextText)
  }
  const updatePending = (key: string, fields: Pick<PendingAttachment, 'attachment' | 'failure'>) =>
    setPending((current) => current.map((item) => (item.key === key ? { ...item, ...fields } : item)))
  const attachWithPaths = (files: readonly FileToAttach[]) => {
    const room = Math.max(0, maximumAttachmentsPerMessage - pending.length)
    const added = files.map(({ file, replaces }, index) => ({
      file,
      replaces,
      key: crypto.randomUUID(),
      name: file.name,
      failure:
        index >= room
          ? `not added: up to ${maximumAttachmentsPerMessage} per message`
          : file.size > maximumAttachmentBytes
            ? 'over 100 MB'
            : undefined,
    }))
    setPending((current) => [...current, ...added.map(({ file, ...item }) => item)])
    for (const { file, replaces, key, failure } of added)
      if (!failure)
        commands.uploadAttachment({ workspaceId, chatId, file }).then(
          (attachment) => updatePending(key, { attachment: replaces ? { ...attachment, replaces } : attachment }),
          (error: unknown) => updatePending(key, { failure: messageOf(error) }),
        )
  }
  const attach = (files: readonly File[]) => attachWithPaths(files.map((file) => ({ file })))
  const latestAttachWithPaths = useRef(attachWithPaths)
  useEffect(() => {
    latestAttachWithPaths.current = attachWithPaths
  })
  const newVersions = use(NewVersionInboxContext)
  useEffect(() => {
    if (threadRootId) return
    const takeNewVersions = () => {
      const versions = newVersions.take(chatId)
      if (versions.length === 0) return
      latestAttachWithPaths.current(versions)
      textareaRef.current?.focus()
    }
    takeNewVersions()
    return newVersions.listen(takeNewVersions)
  }, [newVersions, chatId, threadRootId])
  const send = async () => {
    if (isUnsendable) return
    const sentPending = pending
    change('')
    setPending([])
    onQuoteChange?.(null)
    textareaRef.current?.focus()
    const attachments = readyAttachments.length > 0 ? readyAttachments : undefined
    if (
      await sending.run(() =>
        commands.sendMessage({ workspaceId, chatId, text, threadRootId, quotedMessageId, attachments }),
      )
    )
      return
    change(isBlank(latestText.current) ? text : `${text}\n${latestText.current}`)
    setPending((current) => [...sentPending, ...current])
    if (quote) onQuoteChange?.(quote)
  }
  const edit = (textarea: HTMLTextAreaElement, textEdit: TextEdit | undefined) => {
    if (!textEdit) return false
    insertKeepingUndo(textarea, textEdit, change)
    return true
  }
  const followCaret = (textarea: HTMLTextAreaElement) => {
    const nextCaret = textarea.selectionStart === textarea.selectionEnd ? textarea.selectionEnd : undefined
    if (nextCaret !== caret) setHighlightedMention(0)
    if (mentionQueryAt(textarea.value, nextCaret ?? 0)?.start !== dismissedMentionStart)
      setDismissedMentionStart(undefined)
    setCaret(nextCaret)
  }
  const mention = (name: string) => {
    const textarea = textareaRef.current
    if (!textarea || !mentionQuery) return
    const insert = mentionTextOf(name)
    const end = mentionQuery.start + insert.length
    edit(textarea, { start: mentionQuery.start, end: textarea.selectionEnd, insert, selectStart: end, selectEnd: end })
    setDismissedMentionStart(mentionQuery.start)
  }
  const handleMentionKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const count = mentionCandidates.length
    const chosen = mentionCandidates[highlighted]
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp')
      setHighlightedMention((highlighted + (event.key === 'ArrowDown' ? 1 : count - 1)) % count)
    else if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
      if (chosen) mention(chosen)
    } else if (event.key === 'Escape') setDismissedMentionStart(mentionQuery?.start)
    else return false
    event.preventDefault()
    event.stopPropagation()
    return true
  }
  const handleKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const textarea = event.currentTarget
    const isPrimary = isApplePlatform ? event.metaKey : event.ctrlKey
    const isOtherModifier = event.altKey || (isApplePlatform ? event.ctrlKey : event.metaKey)
    const isPlainKey = !isPrimary && !isOtherModifier && !event.nativeEvent.isComposing
    if (mentionCandidates.length > 0 && isPlainKey && handleMentionKey(event)) return
    if (event.key === 'Escape' && isPlainKey) {
      textarea.blur()
      return
    }
    if (event.key === 'ArrowUp' && isPlainKey && !event.shiftKey && isBlank(textarea.value) && lastSentText) {
      event.preventDefault()
      edit(textarea, {
        start: 0,
        end: textarea.value.length,
        insert: lastSentText,
        selectStart: lastSentText.length,
        selectEnd: lastSentText.length,
      })
      return
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      send()
      return
    }
    if (event.key === 'Enter' && !event.shiftKey && !isPrimary && !isOtherModifier && !event.nativeEvent.isComposing) {
      if (edit(textarea, continuedList(selectionOf(textarea)))) event.preventDefault()
      return
    }
    if (event.key === 'Tab' && isPlainKey) {
      if (edit(textarea, indentedList(selectionOf(textarea), event.shiftKey))) event.preventDefault()
      return
    }
    const formatting = formattingOfKey({ key: event.key, isPrimary, isShift: event.shiftKey, isOtherModifier })
    if (formatting && edit(textarea, formattedText(selectionOf(textarea), formatting))) event.preventDefault()
  }
  const paste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const { clipboardData, currentTarget } = event
    if (clipboardData.files.length > 0 && !clipboardData.types.includes('text/plain')) {
      event.preventDefault()
      if (!isBlocked) attach([...clipboardData.files])
      return
    }
    if (edit(currentTarget, linkedPaste(selectionOf(currentTarget), clipboardData.getData('text/plain'))))
      event.preventDefault()
  }
  const dragOver = (event: DragEvent) => {
    if (isBlocked || !event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    setIsDraggingFiles(true)
  }
  const dragLeave = (event: DragEvent) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setIsDraggingFiles(false)
  }
  const drop = (event: DragEvent) => {
    setIsDraggingFiles(false)
    if (isBlocked || event.dataTransfer.files.length === 0) return
    event.preventDefault()
    attach([...event.dataTransfer.files])
  }
  return (
    <Provider>
      {isBlocked && <div className="text-sm text-muted">{blockedNotice}</div>}
      {aboveBox}
      <ErrorMessage message={sending.errorMessage && `Not sent: ${sending.errorMessage}`} />
      <fieldset
        aria-label={threadRootId ? 'Reply box' : 'Message box'}
        data-dragging-files={isDraggingFiles || undefined}
        onDragOver={dragOver}
        onDragLeave={dragLeave}
        onDrop={drop}
        className="relative m-0 min-w-0 rounded-xl border border-line bg-raised p-0 has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:outline-focus has-[textarea:focus-visible]:-outline-offset-1 data-[dragging-files]:outline-2 data-[dragging-files]:outline-dashed data-[dragging-files]:outline-focus"
      >
        {mentionCandidates.length > 0 && (
          <MentionList id={mentionListId} names={mentionCandidates} highlighted={highlighted} onChoose={mention} />
        )}
        {quote && onQuoteChange && <QuoteBar quote={quote} onCancel={() => onQuoteChange(null)} />}
        {pending.length > 0 && (
          <PendingAttachments
            pending={pending}
            onRemove={(key) => setPending((current) => current.filter((item) => item.key !== key))}
          />
        )}
        <div className="flex items-end gap-1 p-2">
          <div className="relative min-w-0 flex-1">
            <textarea
              ref={textareaRef}
              aria-label={threadRootId ? 'Reply' : 'Message'}
              rows={1}
              className={`${composerTextClass} block w-full resize-none bg-transparent text-transparent caret-ink outline-none field-sizing-content`}
              onScroll={(event) => {
                if (styledTextRef.current) styledTextRef.current.scrollTop = event.currentTarget.scrollTop
              }}
              value={text}
              aria-autocomplete="list"
              aria-controls={mentionCandidates.length > 0 ? mentionListId : undefined}
              aria-activedescendant={mentionCandidates.length > 0 ? `${mentionListId}-${highlighted}` : undefined}
              onChange={(event) => {
                change(event.target.value)
                followCaret(event.target)
              }}
              onSelect={(event) => followCaret(event.currentTarget)}
              onBlur={() => setCaret(undefined)}
              onKeyDown={handleKey}
              onPaste={paste}
            />
            <StyledMarkdown ref={styledTextRef} text={text} />
          </div>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            onChange={(event) => {
              attach([...(event.target.files ?? [])])
              event.target.value = ''
            }}
          />
          <Shortcut label="Attach files (up to 100 MB each)">
            <Trigger
              type="button"
              aria-label="Attach files"
              disabled={isBlocked}
              onClick={() => fileInputRef.current?.click()}
              className={`${iconButtonClass} text-muted hover:bg-hover hover:text-ink disabled:hover:bg-transparent`}
            >
              <Paperclip aria-hidden size={18} />
            </Trigger>
          </Shortcut>
          <Shortcut label={`Send (${sendKeyLabel})`}>
            <Trigger
              type="button"
              aria-label="Send"
              disabled={isUnsendable}
              onClick={send}
              className={`${iconButtonClass} bg-accent text-accent-ink hover:bg-accent-hover disabled:hover:bg-accent`}
            >
              <ArrowUp aria-hidden size={18} />
            </Trigger>
          </Shortcut>
        </div>
        {bottomBar && (
          <div className="flex min-w-0 items-center gap-1 border-t border-line px-1.5 py-1 max-md:flex-wrap">
            {bottomBar}
          </div>
        )}
      </fieldset>
    </Provider>
  )
}
