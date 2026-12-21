export const gracePeriodHours = 72
const hourMilliseconds = 60 * 60 * 1000

export const graceEndOf = (firstFailureAt: Date) =>
  new Date(firstFailureAt.getTime() + gracePeriodHours * hourMilliseconds)

export const isGraceOver = (graceEndsAt: Date | null, now: Date) =>
  graceEndsAt !== null && graceEndsAt.getTime() <= now.getTime()
