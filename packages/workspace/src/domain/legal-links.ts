export type LegalLinks = { termsUrl: string; privacyUrl: string }

const httpsUrlPattern = /^https:\/\/[^/?#\s]+([/?#]\S*)?$/

const httpsUrlOf = (setting: { name: string; value: string | undefined; example: string }) => {
  const trimmed = (setting.value ?? '').trim()
  if (trimmed === '') return undefined
  if (!httpsUrlPattern.test(trimmed) || URL.parse(trimmed) === null)
    throw new Error(`${setting.name} must be an https URL, such as ${setting.example}`)
  return trimmed
}

export const legalLinksOf = (settings: { terms: string | undefined; privacy: string | undefined }) => {
  const termsUrl = httpsUrlOf({ name: 'SPYRIA_TERMS_URL', value: settings.terms, example: 'https://example.com/terms' })
  const privacyUrl = httpsUrlOf({
    name: 'SPYRIA_PRIVACY_URL',
    value: settings.privacy,
    example: 'https://example.com/privacy',
  })
  if (termsUrl && privacyUrl) return { termsUrl, privacyUrl } satisfies LegalLinks
  if (termsUrl || privacyUrl)
    throw new Error('Set both SPYRIA_TERMS_URL and SPYRIA_PRIVACY_URL, or neither: free workspaces ask to accept both')
  return undefined
}

export const acceptsLegalLinks = (formValue: unknown) => formValue === 'yes'
