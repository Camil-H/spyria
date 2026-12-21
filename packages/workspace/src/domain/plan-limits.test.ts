import { expect, test } from 'bun:test'
import { externalGuestRoleId, memberRoleId } from '@spyria/kernel'
import { joinRefusalOf, requireCustomRolesOnPlan, requireRoomToInvite } from './plan-limits.ts'

const starter = { members: 5, externalGuests: false, customRoles: false }
const team = { members: null, externalGuests: true, customRoles: true }
const counted = (count: number) => async () => count
const notCounted = async () => {
  throw new Error('an unlimited plan counts nobody')
}
const refusalOf = async (attempt: Promise<unknown>) =>
  attempt.then(
    () => undefined,
    (error: Error & { code?: string }) => ({ code: error.code, message: error.message }),
  )

test('an invite is refused once members and pending member invites reach the limit, never below it', async () => {
  expect(await refusalOf(requireRoomToInvite(starter, memberRoleId, counted(4)))).toBeUndefined()
  for (const taken of [5, 7])
    expect(await refusalOf(requireRoomToInvite(starter, memberRoleId, counted(taken)))).toEqual({
      code: 'member_limit_reached',
      message:
        'This workspace has the 5 members of the free plan, pending invites included. An Admin can upgrade to Team to invite more.',
    })
})

test('a guest invite is refused on a plan without external guests, whatever the member count', async () => {
  expect(await refusalOf(requireRoomToInvite(starter, externalGuestRoleId, notCounted))).toEqual({
    code: 'external_guests_not_on_plan',
    message: 'The free plan has no external guests. An Admin can upgrade to Team to invite them.',
  })
})

test('a plan with no limit takes every invite without counting', async () => {
  expect(await refusalOf(requireRoomToInvite(team, memberRoleId, notCounted))).toBeUndefined()
  expect(await refusalOf(requireRoomToInvite(team, externalGuestRoleId, notCounted))).toBeUndefined()
})

test('joining is refused, naming the workspace, once its members reach the limit or as a guest', async () => {
  const joining = { role: memberRoleId, workspaceName: 'Acme' }
  expect(await joinRefusalOf(starter, joining, counted(4))).toBeUndefined()
  expect((await joinRefusalOf(starter, joining, counted(5)))?.message).toBe(
    'Acme has the 5 members of the free plan, so you cannot join it yet. An Admin of it can upgrade to Team to let you in.',
  )
  expect((await joinRefusalOf(starter, { ...joining, role: externalGuestRoleId }, notCounted))?.message).toBe(
    'Acme is on the free plan, which has no external guests. An Admin of it can upgrade to Team to let you in.',
  )
  expect(await joinRefusalOf(team, joining, notCounted)).toBeUndefined()
})

test('a custom role is refused on a plan with the built-in roles only', () => {
  expect(() => requireCustomRolesOnPlan(starter)).toThrow(
    'The free plan has the built-in roles only. An Admin can upgrade to Team to create custom roles.',
  )
  expect(() => requireCustomRolesOnPlan(team)).not.toThrow()
})
