import { dayMilliseconds } from '@spyria/kernel'

export const workspaceDeletionGraceMilliseconds = 7 * dayMilliseconds
export const purgeStages = ['release', 'delete'] as const
export type PurgeStage = (typeof purgeStages)[number]
export const haltAfterJobLeaseMilliseconds = 6 * 60 * 1000
