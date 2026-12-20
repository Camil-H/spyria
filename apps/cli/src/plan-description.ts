export type IncludedRuntimeHours = { small: number; medium: number; large: number }

export const planDescriptionOf = (plan: string, includedRuntimeHours: IncludedRuntimeHours | null | undefined) => {
  if (plan === 'grandfathered') return 'Grandfathered'
  const name = `${plan.charAt(0).toUpperCase()}${plan.slice(1)}`
  if (plan !== 'enterprise') return name
  if (!includedRuntimeHours) return `${name}, no cap on runtime hours`
  const { small, medium, large } = includedRuntimeHours
  return `${name}, ${small} small, ${medium} medium and ${large} large runtime hours a month`
}
