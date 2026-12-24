import { log } from '@spyria/kernel'
import { accountProvidersOf, type InstanceApps } from '@spyria/workspace/server'
import { isSelfServeOpen, type SsoDependencies } from './sso.ts'

type FreeSignUpSettings = Pick<SsoDependencies, 'billing' | 'organizations'> & {
  authMode: 'dex' | 'sso'
  instanceApps: InstanceApps
}

export const isFreeSignUpWithoutAccountSignIn = ({ authMode, instanceApps, ...settings }: FreeSignUpSettings) =>
  isSelfServeOpen(settings) && authMode === 'sso' && accountProvidersOf(instanceApps).length === 0

export const warnWhenFreeSignUpCannotWork = (settings: FreeSignUpSettings) => {
  if (!isFreeSignUpWithoutAccountSignIn(settings)) return
  log.warn({
    event: 'workspace.free_sign_up_unavailable',
    body: 'Billing is on, but no Google, Microsoft or OIDC account sign-in is configured: nobody can create a free workspace until one is',
  })
}
