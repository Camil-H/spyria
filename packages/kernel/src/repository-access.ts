import { DomainError, errorKind } from './errors.ts'
import { ownValueOf } from './tool-access.ts'
import { isExternalGuestRole } from './workspace-access.ts'

export type RepositoryRestrictions = Readonly<Record<string, readonly string[]>>
export type RepositoryAccessChange = Readonly<{ roleId: string; repositories: readonly string[]; isAllowed: boolean }>

const noRestrictions: RepositoryRestrictions = {}

export const isRepositoryRestrictions = (value: unknown): value is RepositoryRestrictions =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.values(value).every((roleIds) => Array.isArray(roleIds) && roleIds.every((id) => typeof id === 'string'))

export const repositoryRestrictionsFrom = (stored: unknown) =>
  isRepositoryRestrictions(stored) ? stored : noRestrictions

const keyOf = (repository: string) => repository.toLowerCase()

const listedRoleIdsOf = (restrictions: RepositoryRestrictions | null, repository: string) =>
  ownValueOf(restrictions ?? {}, keyOf(repository)) ?? []

const isListedWhenAllowed = isExternalGuestRole

export const mayRoleUseRepository = (restrictions: RepositoryRestrictions | null, roleId: string, repository: string) =>
  listedRoleIdsOf(restrictions, repository).includes(roleId) === isListedWhenAllowed(roleId)

export const repositoryRestrictionsWith = (
  restrictions: RepositoryRestrictions | null,
  { roleId, repositories, isAllowed }: RepositoryAccessChange,
): RepositoryRestrictions => {
  const changed = new Map(Object.entries(restrictions ?? {}))
  for (const repository of repositories) {
    const otherRoleIds = listedRoleIdsOf(restrictions, repository).filter((listed) => listed !== roleId)
    const listedRoleIds = isAllowed === isListedWhenAllowed(roleId) ? [...otherRoleIds, roleId] : otherRoleIds
    if (listedRoleIds.length === 0) changed.delete(keyOf(repository))
    else changed.set(keyOf(repository), listedRoleIds)
  }
  return Object.fromEntries(changed)
}

export const RepositoryNotAllowed = errorKind(
  'repository_not_allowed',
  (repository: string) => `Your role may not use ${repository}`,
  DomainError,
)
