export const billingModes = ['off', 'stripe'] as const
export type Billing = (typeof billingModes)[number]

export const billingOf = (setting: string | undefined): Billing => {
  const trimmed = (setting ?? '').trim()
  if (trimmed === '') return 'off'
  const mode = billingModes.find((known) => known === trimmed)
  if (!mode) throw new Error(`SPYRIA_BILLING must be off or stripe, not ${trimmed}`)
  return mode
}

export const billingRefusalOf = (billing: Billing, servesSeveralOrganizations: boolean) =>
  billing === 'stripe' && !servesSeveralOrganizations
    ? 'SPYRIA_BILLING=stripe sells a plan to each organization of an instance serving several: set SPYRIA_ORGANIZATIONS=several, or turn billing off'
    : undefined

const isEnterpriseUrl = (value: string) => {
  const url = URL.parse(value)
  return url !== null && (url.protocol === 'https:' || (url.protocol === 'mailto:' && url.pathname.includes('@')))
}

export const enterpriseUrlOf = (setting: string | undefined) => {
  const trimmed = (setting ?? '').trim()
  if (trimmed === '') return undefined
  if (!isEnterpriseUrl(trimmed))
    throw new Error('SPYRIA_ENTERPRISE_URL must be an https URL or a mailto: address, such as mailto:sales@example.com')
  return trimmed
}
