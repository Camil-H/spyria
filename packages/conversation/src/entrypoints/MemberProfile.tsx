import { Content, Item, Root, Trigger } from '@radix-ui/react-dropdown-menu'
import type { MemberId } from '@spyria/kernel'
import { ErrorMessage, focusRing, MemberAvatar, menuContentClass, smallButtonClass, useGuardedAction } from '@spyria/ui'
import { use, useState } from 'react'
import { MemberProfileContext } from './providers.tsx'

const profileAvatarSize = 40

export const MemberProfile = ({
  memberId,
  name,
  avatar,
}: {
  memberId: MemberId
  name: string
  avatar: string | null
}) => {
  const { viewerId, openDirectChat } = use(MemberProfileContext)
  const { errorMessage, isPending, run } = useGuardedAction()
  const [isOpen, setIsOpen] = useState(false)
  const canMessage = openDirectChat !== undefined && memberId !== viewerId
  return (
    <Root open={isOpen} onOpenChange={setIsOpen}>
      <Trigger className={`flex min-w-0 items-center gap-2 rounded-md hover:underline ${focusRing}`}>
        <MemberAvatar name={name} image={avatar} />
        <span className="truncate text-sm font-medium">{name}</span>
      </Trigger>
      <Content
        align="start"
        sideOffset={4}
        aria-label={name}
        className={`${menuContentClass} flex w-64 flex-col gap-3 p-3`}
      >
        <div className="flex items-center gap-3">
          <MemberAvatar name={name} image={avatar} size={profileAvatarSize} />
          <span className="min-w-0 truncate font-medium">{name}</span>
        </div>
        {canMessage && (
          <>
            <Item
              disabled={isPending}
              className={`${smallButtonClass} self-start outline-none data-highlighted:bg-accent-hover`}
              onSelect={async (event) => {
                event.preventDefault()
                if (await run(() => openDirectChat(memberId))) setIsOpen(false)
              }}
            >
              {isPending ? 'Opening…' : 'DM'}
            </Item>
            <p className="text-xs text-muted">DMs are private channels and can never be reached by agents.</p>
            <ErrorMessage message={errorMessage} />
          </>
        )}
      </Content>
    </Root>
  )
}
