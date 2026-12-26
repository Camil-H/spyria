import { expect, test } from 'bun:test'
import { acme, alice, createMockSnapshot, globex } from '@spyria/db'
import { workspaceId } from '@spyria/kernel'
import { listWorkspaces } from './list-workspaces.ts'

const initech = workspaceId('workspace-initech')
const snapshot = createMockSnapshot()
const onlyAcmeSynced = {
  ...snapshot,
  workspaces: snapshot.workspaces.filter((workspace) => workspace.id === acme),
  accountWorkspaces: [
    { id: globex, name: 'Globex' },
    { id: acme, name: 'Acme before its rename' },
    { id: initech, name: 'Initech' },
  ],
}

test('the workspaces of the account keep their order, a synced workspace showing its live name', () => {
  expect(listWorkspaces(alice)(onlyAcmeSynced)).toEqual([
    { id: globex, name: 'Globex' },
    { id: acme, name: 'Acme' },
    { id: initech, name: 'Initech' },
  ])
})

test('a synced workspace the account did not list yet comes last, and one the member was removed from is left out', () => {
  const removedFromAcme = {
    ...snapshot,
    accountWorkspaces: [{ id: initech, name: 'Initech' }],
    memberships: snapshot.memberships.map((membership) =>
      membership.memberId === alice && membership.workspaceId === acme
        ? { ...membership, removedAt: '2026-10-17T00:00:00.000Z' }
        : membership,
    ),
  }
  expect(listWorkspaces(alice)(removedFromAcme)).toEqual([
    { id: initech, name: 'Initech' },
    { id: globex, name: 'Globex' },
  ])
})
