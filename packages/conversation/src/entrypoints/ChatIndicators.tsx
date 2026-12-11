import { Content, Portal, Provider, Root, Trigger } from '@radix-ui/react-tooltip'
import { useDraftQuery, useQuery } from '@spyria/db/react'
import { type ChatId, workspaceId } from '@spyria/kernel'
import { useSession } from '@spyria/session'
import { tooltipClass } from '@spyria/ui'
import {
  Check,
  CircleAlert,
  CircleQuestionMark,
  CircleX,
  createLucideIcon,
  Hourglass,
  type LucideIcon,
  Pencil,
} from 'lucide-react'
import { useParams } from 'react-router'
import { type AgentStatus, agentStatusLabels } from '../domain/agent-status.ts'
import { getAgentStatus, isAgentWaitingOn } from '../queries/get-agent-status.ts'
import { getDraft } from '../queries/get-draft.ts'
import { hasUnread } from '../queries/has-unread.ts'

const Zzz = createLucideIcon('zzz', [
  ['path', { d: 'M3 13h7l-7 8h7', key: 'large' }],
  ['path', { d: 'M14 4h6l-6 7h6', key: 'small' }],
])

const statusIcons: Record<AgentStatus, { Icon: LucideIcon; color: string }> = {
  working: { Icon: Hourglass, color: 'text-info' },
  waiting: { Icon: CircleQuestionMark, color: 'text-warning' },
  error: { Icon: CircleX, color: 'text-danger' },
  sleeping: { Icon: Zzz, color: 'text-muted' },
  done: { Icon: Check, color: 'text-success' },
}
const plainUnreadIcon = { Icon: CircleAlert, color: 'text-ink' }

export const ChatIndicators = ({ chatId }: { chatId: ChatId }) => {
  const { memberId } = useSession()
  const chatWorkspaceId = workspaceId(useParams().workspaceId ?? '')
  const isUnread = useQuery(hasUnread, chatWorkspaceId, chatId, memberId)
  const isDraftPresent = useDraftQuery(getDraft, chatWorkspaceId, chatId, memberId) !== ''
  const agentStatus = useQuery(getAgentStatus, chatWorkspaceId, chatId)
  const isWaitingOnViewer = useQuery(isAgentWaitingOn, chatWorkspaceId, chatId, memberId)
  const statusLabel = agentStatus && agentStatusLabels[agentStatus]
  const label = isUnread ? (statusLabel ? `Unread messages · ${statusLabel}` : 'Unread messages') : statusLabel
  const { Icon, color } = agentStatus ? statusIcons[agentStatus] : plainUnreadIcon
  return (
    <>
      {(isUnread || isWaitingOnViewer) && (
        <Provider>
          <Root>
            <Trigger asChild>
              <Icon role="img" aria-label={label ?? undefined} size={14} className={`shrink-0 ${color}`} />
            </Trigger>
            <Portal>
              <Content sideOffset={6} className={tooltipClass}>
                {label}
              </Content>
            </Portal>
          </Root>
        </Provider>
      )}
      {isWaitingOnViewer && (
        <span aria-hidden className="text-xs text-warning md:hidden">
          Needs an answer
        </span>
      )}
      {isDraftPresent && <Pencil role="img" aria-label="Has unsent draft" size={12} className="shrink-0 text-muted" />}
    </>
  )
}
