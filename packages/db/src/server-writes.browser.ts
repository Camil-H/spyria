const skippedOnClient = async () => undefined

export const insertLlmCredential = skippedOnClient
export const gatewayKeyRefsOf = async () => []
export const gatewayKeyRefOf = skippedOnClient
export const virtualKeyIdOf = skippedOnClient
export const virtualKeyNameOf = skippedOnClient
export const reserveVirtualKeyName = skippedOnClient
export const virtualKeyIdsIn = async () => []
export const memberModelsOf = skippedOnClient
export const aiProviderAllowListOf = async () => null
export const setModelDirectory = skippedOnClient
export const listedModelsOf = () => []
export const setVirtualKeyId = skippedOnClient
export const lockMembership = skippedOnClient
export const lockInvitation = skippedOnClient
export const lockWorkspaceRole = skippedOnClient
export const lockWorkspace = skippedOnClient
export const lockWorkspacePlanName = skippedOnClient
export const saveWorkspacePlan = skippedOnClient
export const lockWorkspaceSubscriptionStatus = skippedOnClient
export const detachWorkspaceSubscription = skippedOnClient
export const hasStarterCreatedBy = async () => false
export const lockOpenInvitation = skippedOnClient
export const lockActiveAdminIds = async () => []
export const verifiedDomainClaimsOn = async () => []
export const enforcesSsoOn = async () => false
export const deleteMemberSessions = skippedOnClient
export const signOutMemberEverywhere = skippedOnClient
export const deleteGitHubConnection = skippedOnClient
export const appendWorkspaceEvent = skippedOnClient
export const enqueueJob = skippedOnClient
export const insertAttachment = skippedOnClient
export const storedAttachmentBytesOf = async () => ({ pendingOfMember: 0, inWorkspace: 0 })
export const deleteAbandonedAttachments = skippedOnClient
export const lockPendingAttachments = async () => []
export const linkAttachments = skippedOnClient
export const deleteMessageAttachments = skippedOnClient
export const keepDeletedMessageText = skippedOnClient
export const redactDeletedMessageEvents = skippedOnClient
export const copySentAttachments = skippedOnClient
export const sentAttachmentOf = skippedOnClient
export const historySettingOf = skippedOnClient
export const pullRequestChangesOf = () => ''
export const keepPullRequestRecordsOf = skippedOnClient
export const lockHistorySetting = skippedOnClient
export const setHistoryDays = skippedOnClient
export const setRuntimeHostSecretHash = skippedOnClient
export const lockRuntimeHost = skippedOnClient
export const findRuntimeHostBySecretHash = skippedOnClient
export const workspaceOfRuntimeHostSecretHash = skippedOnClient
export const expireRuntimeHostClaims = skippedOnClient
export const refreshMachineCounts = skippedOnClient
export const lockRuntimes = async () => []
export const lockRuntimeHostLoads = async () => []
export const lockWorkspaceHostLoads = async () => []
export const lockWarmRuntimes = async () => []
export const findWarmRuntimes = async () => []
export const insertWarmRuntime = skippedOnClient
export const updateWarmRuntime = skippedOnClient
export const deleteWarmRuntime = skippedOnClient
export const serverOnlyRuntimeValueOf = skippedOnClient
export const setServerOnlyRuntimeValue = skippedOnClient
export const rememberAgentConversation = skippedOnClient
export const advanceChatReadMarker = skippedOnClient
export const advanceThreadReadMarker = skippedOnClient
export const lockChat = skippedOnClient
export const lockChatTurn = async () => null
export const setChatTurnPrompter = skippedOnClient
export const chatTurnOf = skippedOnClient
export const setChatTurnFailure = skippedOnClient
export const runtimeChatOfLlmTokenHash = skippedOnClient
export const pendingPrompts = async () => []
export const openTaskStepsOf = async () => []
export const activeAgentTurns = async () => []
export const setRuntimesHostOffline = skippedOnClient
export const setRuntimesHostOnline = skippedOnClient
export const isChatEventStored = async () => false
export const lastAgentEvent = skippedOnClient
export const lastConversationEvent = skippedOnClient
export const lastSessionId = skippedOnClient
export const chatEventsOf = async () => []
export const finishedToolCallEventOf = skippedOnClient
export const lastAdapterModelsOf = skippedOnClient
export const isWorkspaceHostOnline = async () => false
export const chatRoutingOf = skippedOnClient
export const setChatAgentModel = skippedOnClient
export const insertRoutingDecision = skippedOnClient
export const insertDelegation = skippedOnClient
export const setDelegationFields = skippedOnClient
export const insertToolCall = skippedOnClient
export const modelCallCostSince = async () => 0
export const runningDelegationOfTokenHash = skippedOnClient
export const stopRunningDelegations = async () => []
export const runningDelegationsIn = async () => []
export const isJobPending = async () => false
export const appendChatEvent = () => Promise.reject(new Error('Chat events are appended on the server only'))
export const isSessionStartPending = async () => false
export const scheduleWorkspaceDeletion = skippedOnClient
export const lockPurge = async () => undefined
export const isWorkspaceDeleted = async () => false
export const suspendWorkspaceRow = async () => false
export const resumeWorkspaceRow = async () => false
export const isWorkspaceSuspended = async () => false
export const workspaceCleanupOf = async () => ({ isPending: false, failed: [] })
export const requeueFailedCleanup = skippedOnClient
export const purgeWorkspaceChunk = async () => 0
export const workspacePurgeTargetsOf = async () => ({ memberIds: [], runtimeChatIds: [] })
export const purgeWorkspaceRows = skippedOnClient
export const openCreatedHostPeriod = skippedOnClient
export const closeCreatedHostPeriod = skippedOnClient
export const createdHostHoursStatement = ''
export const createdHostHoursOf = async () => []
export const teamHostSecondsOf = async () => []
export const lastTeamHostSecondOf = async () => null
export const recordWorkspacePlanChange = skippedOnClient
export const lockNextUnsentRuntimeReport = skippedOnClient
