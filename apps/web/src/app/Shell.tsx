import { BillingCommandsProvider } from '@spyria/billing'
import {
  ChatIndicators,
  ChatView,
  ConversationProvider,
  Markdown,
  RuntimeFilePreview,
  RuntimeMenu,
  SearchDialog,
  useNewVersionSender,
} from '@spyria/conversation'
import { StoreProvider } from '@spyria/db/react'
import { chatId as toChatId, type WorkspaceId } from '@spyria/kernel'
import { OnboardingProvider, SidebarChecklistLink } from '@spyria/onboarding'
import { ChatScreens, PanelProvider, PanelToggle, SidePanel } from '@spyria/panel'
import { ProfileProvider } from '@spyria/profile'
import { MachineOfflineNotice, RuntimeProvider, RuntimeStatus } from '@spyria/runtime'
import { SessionProvider, useSession } from '@spyria/session'
import { KeyboardShortcuts, ToastProvider } from '@spyria/ui'
import { BudgetNotice, UsageProvider } from '@spyria/usage'
import {
  NoChatSelected,
  TransferChatForm,
  useOpenDirectChat,
  WorkspaceLayout,
  WorkspaceProvider,
} from '@spyria/workspace'
import { lazy, Suspense } from 'react'
import { BrowserRouter, Link, Navigate, Route, Routes, useOutletContext, useParams } from 'react-router'
import { BillingNotices } from './BillingNotices.tsx'
import type { Application } from './factory.ts'

const SettingsRoute = lazy(() => import('./SettingsRoute.tsx'))
const ProfileRoute = lazy(() => import('./ProfileRoute.tsx'))
const ChatUsageTable = lazy(() => import('@spyria/usage').then(({ ChatUsageTable }) => ({ default: ChatUsageTable })))

const ChatRoute = ({ commands }: { commands: Application['conversationCommands'] }) => {
  const workspaceId = useOutletContext<WorkspaceId>()
  const chatId = toChatId(useParams().chatId ?? '')
  const { memberId } = useSession()
  const sendNewVersion = useNewVersionSender()
  const openDirectChat = useOpenDirectChat(workspaceId)
  const panelProps = {
    workspaceId,
    chatId,
    Markdown,
    FilePreview: RuntimeFilePreview,
    onNewVersion: (path: string, file: File) => sendNewVersion({ chatId, file, replaces: path }),
  }
  const blockedNotice = (
    <>
      Connect an LLM key in your profile to prompt.{' '}
      <Link to={`/w/${workspaceId}/profile/llm-keys`} className="underline">
        Open profile
      </Link>
    </>
  )
  const usageTab = <ChatUsageTable workspaceId={workspaceId} chatId={chatId} />
  return (
    <div className="flex h-full">
      <ChatView
        headerActions={<PanelToggle workspaceId={workspaceId} chatId={chatId} />}
        belowHeader={<ChatScreens {...panelProps} usageTab={usageTab} />}
        runtimeStatus={({ canRetry, canManage, isAgentWorking }) => (
          <RuntimeStatus
            workspaceId={workspaceId}
            chatId={chatId}
            onRetry={canRetry ? () => commands.retryAgent({ workspaceId, chatId }) : undefined}
            menu={
              canManage
                ? (status) => (
                    <RuntimeMenu workspaceId={workspaceId} chatId={chatId} isAgentWorking={isAgentWorking}>
                      {status}
                    </RuntimeMenu>
                  )
                : undefined
            }
          />
        )}
        machineNotice={<MachineOfflineNotice workspaceId={workspaceId} chatId={chatId} />}
        blockedNotice={blockedNotice}
        budgetNotice={<BudgetNotice workspaceId={workspaceId} memberId={memberId} />}
        frozenActions={<TransferChatForm workspaceId={workspaceId} chatId={chatId} />}
        onDirectMessage={openDirectChat}
      />
      <SidePanel {...panelProps} usageTab={usageTab} />
    </div>
  )
}

export const App = ({ app }: { app: Application }) => (
  <ToastProvider>
    <StoreProvider store={app.store}>
      <SessionProvider session={app.session}>
        <WorkspaceProvider commands={app.workspaceCommands}>
          <ConversationProvider commands={app.conversationCommands} agentStream={app.agentStream}>
            <ProfileProvider commands={app.profileCommands}>
              <RuntimeProvider commands={app.runtimeCommands}>
                <UsageProvider commands={app.usageCommands}>
                  <BillingCommandsProvider commands={app.billingCommands}>
                    <OnboardingProvider commands={app.onboardingCommands}>
                      <BrowserRouter>
                        <PanelProvider commands={app.panelCommands}>
                          <Routes>
                            <Route
                              path="/w/:workspaceId"
                              element={
                                <WorkspaceLayout
                                  chatAdornment={(chatId) => <ChatIndicators chatId={chatId} />}
                                  sidebarTopItem={(props) => <SidebarChecklistLink {...props} />}
                                  notices={(workspaceId) => (
                                    <Suspense>
                                      <BillingNotices workspaceId={workspaceId} />
                                    </Suspense>
                                  )}
                                  searchDialog={(props) => (
                                    <Suspense>
                                      <SearchDialog {...props} />
                                    </Suspense>
                                  )}
                                />
                              }
                            >
                              <Route index element={<NoChatSelected />} />
                              <Route path="chats/:chatId" element={<ChatRoute commands={app.conversationCommands} />} />
                              <Route
                                path="settings/:card?"
                                element={
                                  <Suspense>
                                    <SettingsRoute />
                                  </Suspense>
                                }
                              />
                              <Route
                                path="profile/:card?"
                                element={
                                  <Suspense>
                                    <ProfileRoute />
                                  </Suspense>
                                }
                              />
                            </Route>
                            <Route
                              path="*"
                              element={<Navigate to={`/w/${app.session.defaultWorkspaceId}`} replace />}
                            />
                          </Routes>
                          <KeyboardShortcuts />
                        </PanelProvider>
                      </BrowserRouter>
                    </OnboardingProvider>
                  </BillingCommandsProvider>
                </UsageProvider>
              </RuntimeProvider>
            </ProfileProvider>
          </ConversationProvider>
        </WorkspaceProvider>
      </SessionProvider>
    </StoreProvider>
  </ToastProvider>
)
