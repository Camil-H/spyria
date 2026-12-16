export const organizationModes = ['one', 'several'] as const
export type Organizations = (typeof organizationModes)[number]

export const organizationsOf = (setting: string | undefined): Organizations => {
  const trimmed = (setting ?? '').trim()
  if (trimmed === '') return 'several'
  const mode = organizationModes.find((known) => known === trimmed)
  if (!mode) throw new Error(`SPYRIA_ORGANIZATIONS must be one or several, not ${trimmed}`)
  return mode
}

export const tooManyWorkspacesFor = (organizations: Organizations, workspaceCount: number) =>
  organizations === 'one' && workspaceCount > 1
    ? `This Spyria holds ${workspaceCount} workspaces, so it serves several organizations: set SPYRIA_ORGANIZATIONS=several, or organizations = "several" with OpenTofu`
    : undefined
