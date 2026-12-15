export const workspaceDeletionGraceMilliseconds = 7 * 24 * 60 * 60 * 1000
export const purgeStages = ['release', 'delete'] as const
export type PurgeStage = (typeof purgeStages)[number]
export const haltAfterJobLeaseMilliseconds = 6 * 60 * 1000
