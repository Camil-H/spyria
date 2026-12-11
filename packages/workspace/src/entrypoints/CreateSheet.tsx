import { Dialog, focusRing } from '@spyria/ui'
import { FolderPlus, type LucideIcon, SquarePen } from 'lucide-react'

const choiceClass = `flex items-center gap-3 rounded-lg px-3 py-3 text-left hover:bg-hover ${focusRing}`

const Choice = ({
  Icon,
  title,
  description,
  onChoose,
}: {
  Icon: LucideIcon
  title: string
  description: string
  onChoose: () => void
}) => (
  <button type="button" className={choiceClass} onClick={onChoose}>
    <Icon aria-hidden className="size-5 shrink-0 text-muted" />
    <span className="flex flex-col">
      <span className="font-medium">{title}</span>
      <span className="text-xs text-muted">{description}</span>
    </span>
  </button>
)

export const CreateSheet = ({
  onNewChat,
  onNewProject,
  onClose,
}: {
  onNewChat: () => void
  onNewProject: () => void
  onClose: () => void
}) => (
  <Dialog label="Create" isSheetOnNarrow onClose={onClose}>
    <div className="flex flex-col gap-1">
      <Choice Icon={SquarePen} title="New chat" description="Talk with members or an agent" onChoose={onNewChat} />
      <Choice Icon={FolderPlus} title="New project" description="Group your chats" onChoose={onNewProject} />
    </div>
  </Dialog>
)
