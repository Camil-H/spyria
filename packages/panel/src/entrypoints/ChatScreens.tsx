import { useQuery } from '@spyria/db/react'
import { useSession } from '@spyria/session'
import { Dialog, focusRing, iconButtonClass } from '@spyria/ui'
import { ArrowLeft, ChevronRight } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router'
import { getChatScreens, type PanelTabId } from '../queries/get-panel-tabs.ts'
import { panelTabs, TabBody } from './panel-tabs.tsx'
import type { PanelProps } from './TabProps.ts'

const screenParam = 'screen'
const openedHereKey = 'chatScreenOpenedHere'

const withScreen = (searchParams: URLSearchParams, tabId: PanelTabId | null) => {
  const next = new URLSearchParams(searchParams)
  if (tabId) next.set(screenParam, tabId)
  else next.delete(screenParam)
  return next
}
const choiceClass = `flex items-center gap-3 rounded-lg px-3 py-3 text-left hover:bg-hover ${focusRing}`

export const ChatScreens = ({ usageTab, ...panelProps }: PanelProps & { usageTab: ReactNode }) => {
  const { workspaceId, chatId } = panelProps
  const { memberId } = useSession()
  const screens = useQuery(getChatScreens, workspaceId, chatId, memberId)
  const [searchParams, setSearchParams] = useSearchParams()
  const location = useLocation()
  const navigate = useNavigate()
  const [isChoosing, setIsChoosing] = useState(false)
  const openScreen = screens.find((tabId) => tabId === searchParams.get(screenParam))
  if (screens.length === 0) return null
  const open = (tabId: PanelTabId) => {
    setIsChoosing(false)
    setSearchParams(withScreen(searchParams, tabId), {
      replace: openScreen !== undefined,
      state: { [openedHereKey]: true },
    })
  }
  const close = () => {
    const isOpenedHere = (location.state as Record<string, unknown> | null)?.[openedHereKey] === true
    if (isOpenedHere) navigate(-1)
    else setSearchParams(withScreen(searchParams, null), { replace: true })
  }
  return (
    <div className="md:hidden">
      <button
        type="button"
        aria-haspopup="dialog"
        onClick={() => setIsChoosing(true)}
        className={`flex w-full items-center gap-2 rounded-md py-2 text-left text-sm text-muted hover:text-ink ${focusRing}`}
      >
        <span className="min-w-0 flex-1 truncate">{screens.map((tabId) => panelTabs[tabId].label).join(' · ')}</span>
        <ChevronRight aria-hidden className="size-4 shrink-0" />
      </button>
      {isChoosing && (
        <Dialog label="This chat" isSheetOnNarrow onClose={() => setIsChoosing(false)}>
          <div className="flex flex-col gap-1">
            {screens.map((tabId) => {
              const { label, Icon } = panelTabs[tabId]
              return (
                <button key={tabId} type="button" className={choiceClass} onClick={() => open(tabId)}>
                  <Icon aria-hidden className="size-5 shrink-0 text-muted" />
                  <span className="font-medium">{label}</span>
                </button>
              )
            })}
          </div>
        </Dialog>
      )}
      {openScreen && (
        <section
          aria-label={panelTabs[openScreen].label}
          className="fixed inset-0 z-30 flex flex-col bg-app pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] text-ink"
        >
          <TabBody
            key={openScreen}
            tabId={openScreen}
            usageTab={usageTab}
            {...panelProps}
            onNewVersion={(path, file) => {
              panelProps.onNewVersion(path, file)
              close()
            }}
            titleStart={
              <button
                type="button"
                aria-label="Back to the chat"
                onClick={close}
                className={`${iconButtonClass} -ml-2`}
              >
                <ArrowLeft aria-hidden size={18} />
              </button>
            }
          />
        </section>
      )}
    </div>
  )
}
