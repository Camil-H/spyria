import { expect, test } from 'bun:test'
import { acceptsLegalLinks, legalLinksOf } from './legal-links.ts'

test('the terms and privacy links are both https URLs, trimmed, or both unset', () => {
  expect(legalLinksOf({ terms: undefined, privacy: undefined })).toBeUndefined()
  expect(legalLinksOf({ terms: ' ', privacy: '' })).toBeUndefined()
  expect(legalLinksOf({ terms: ' https://example.com/terms ', privacy: 'https://example.com/privacy#data' })).toEqual({
    termsUrl: 'https://example.com/terms',
    privacyUrl: 'https://example.com/privacy#data',
  })
})

test('a terms or privacy link that is not an https URL, or one set without the other, is refused', () => {
  for (const refused of ['http://example.com/terms', 'mailto:legal@example.com', 'https://', 'https://exa mple.com'])
    expect(() => legalLinksOf({ terms: refused, privacy: 'https://example.com/privacy' })).toThrow(
      'SPYRIA_TERMS_URL must be an https URL, such as https://example.com/terms',
    )
  expect(() => legalLinksOf({ terms: 'https://example.com/terms', privacy: 'ftp://example.com/privacy' })).toThrow(
    'SPYRIA_PRIVACY_URL must be an https URL, such as https://example.com/privacy',
  )
  expect(() => legalLinksOf({ terms: 'https://example.com/terms', privacy: undefined })).toThrow(
    'Set both SPYRIA_TERMS_URL and SPYRIA_PRIVACY_URL, or neither: free workspaces ask to accept both',
  )
  expect(() => legalLinksOf({ terms: '', privacy: 'https://example.com/privacy' })).toThrow(
    'Set both SPYRIA_TERMS_URL and SPYRIA_PRIVACY_URL, or neither',
  )
})

test('only the checked box of the creation form accepts the terms', () => {
  expect(acceptsLegalLinks('yes')).toBe(true)
  for (const refused of [undefined, '', 'no', 'on', ['yes']]) expect(acceptsLegalLinks(refused)).toBe(false)
})
