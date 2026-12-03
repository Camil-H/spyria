import { ownValueOf } from './tool-access.ts'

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

const refusedRoleIdsOf = (restrictions: RepositoryRestrictions | null, repository: string) =>
  ownValueOf(restrictions ?? {}, keyOf(repository)) ?? []

export const mayRoleUseRepository = (restrictions: RepositoryRestrictions | null, roleId: string, repository: string) =>
  !refusedRoleIdsOf(restrictions, repository).includes(roleId)

export const repositoryRestrictionsWith = (
  restrictions: RepositoryRestrictions | null,
  { roleId, repositories, isAllowed }: RepositoryAccessChange,
): RepositoryRestrictions => {
  const changed = new Map(Object.entries(restrictions ?? {}))
  for (const repository of repositories) {
    const otherRoleIds = refusedRoleIdsOf(restrictions, repository).filter((refused) => refused !== roleId)
    const refusedRoleIds = isAllowed ? otherRoleIds : [...otherRoleIds, roleId]
    if (refusedRoleIds.length === 0) changed.delete(keyOf(repository))
    else changed.set(keyOf(repository), refusedRoleIds)
  }
  return Object.fromEntries(changed)
}
