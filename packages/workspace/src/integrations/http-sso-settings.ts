import type { WorkspaceId } from '@spyria/kernel'
import type { SsoPreset, SsoSettingsView, SsoSuggestion, WorkspaceAddresses } from '../domain/sso.ts'
import { bodyOf, type GetAsMember, type PostAsMember } from './http-body.ts'

export const ssoSettingsPath = '/api/sso-settings'
export const ssoStopPath = `${ssoSettingsPath}/stop`
export const ssoAddressesPath = `${ssoSettingsPath}/addresses`
export const ssoPresetPath = `${ssoSettingsPath}/preset`

const noAddresses: WorkspaceAddresses = { addresses: [], count: 0 }

export const createHttpSsoSettingsCommands = (postAsMember: PostAsMember, getAsMember: GetAsMember) => ({
  readSsoSettings: async ({ workspaceId }: { workspaceId: WorkspaceId }) => {
    const { settings = null, suggestion } = await bodyOf<{
      settings?: SsoSettingsView | null
      suggestion?: SsoSuggestion
    }>(await getAsMember(workspaceId, ssoSettingsPath))
    return { settings, suggestion }
  },
  readAddressesToCheck: async ({ workspaceId }: { workspaceId: WorkspaceId }) => {
    const { atOtherDomains = noAddresses, everyone = noAddresses } = await bodyOf<{
      atOtherDomains?: WorkspaceAddresses
      everyone?: WorkspaceAddresses
    }>(await getAsMember(workspaceId, ssoAddressesPath))
    return { atOtherDomains, everyone }
  },
  readSignInPreset: async ({ workspaceId }: { workspaceId: WorkspaceId }) => {
    const { preset = null } = await bodyOf<{ preset?: SsoPreset | null }>(await getAsMember(workspaceId, ssoPresetPath))
    return preset
  },
  stopSso: async ({ workspaceId }: { workspaceId: WorkspaceId }) => {
    await bodyOf(await postAsMember(workspaceId, ssoStopPath))
  },
})
