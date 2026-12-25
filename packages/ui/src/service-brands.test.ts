import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { siFigma, siGmail, siGoogledrive, siNotion, siVercel } from 'simple-icons'
import simpleIcons from 'simple-icons/icons.json'
import {
  brandNamesOf,
  logoColorOf,
  serviceBrandOf,
  serviceBrands,
  simpleIconNamed,
  simpleIconsByNameOf,
} from './service-brands.ts'

const webPublicFolder = join(import.meta.dir, '../../../apps/web/public')

describe('serviceBrandOf', () => {
  test('recognises a service by the host of its address, whatever the server is named', () => {
    expect(serviceBrandOf('Docs wiki', 'https://mcp.notion.com/mcp')?.logo).toBe(siNotion)
  })

  test('tells Google products apart by their own host', () => {
    expect(serviceBrandOf('Mail', 'https://gmailmcp.googleapis.com/mcp/v1')?.logo).toBe(siGmail)
    expect(serviceBrandOf('Files', 'https://drivemcp.googleapis.com/mcp/v1')?.logo).toBe(siGoogledrive)
  })

  test('does not take a host that only ends with the same letters', () => {
    expect(serviceBrandOf('Internal', 'https://notnotion.com/mcp')).toBeUndefined()
  })

  test('falls back to the name when the address is a proxy or not a URL', () => {
    expect(serviceBrandOf('Notion (team)', 'https://tools.example.com/mcp')?.logo).toBe(siNotion)
    expect(serviceBrandOf('Google Drive', 'not a url')?.logo).toBe(siGoogledrive)
  })

  test('shows the official mark of a service missing from Simple Icons', () => {
    expect(serviceBrandOf('Team chat', 'https://mcp.slack.com/mcp')?.logo).toBe('/service-marks/slack.svg')
  })

  test('serves every official mark from the web app', async () => {
    const marks = serviceBrands.flatMap(({ logo }) => (typeof logo === 'string' ? [logo] : []))
    const missing = []
    for (const mark of marks) if (!(await Bun.file(join(webPublicFolder, mark)).exists())) missing.push(mark)
    expect(missing).toEqual([])
  })

  test('knows nothing of an unknown server', () => {
    expect(serviceBrandOf('Billing', 'https://billing.internal.example/mcp')).toBeUndefined()
  })
})

describe('brandNamesOf', () => {
  test('tries the whole name, then fewer and fewer of its first words', () => {
    expect(brandNamesOf('Google Maps MCP')).toEqual(['googlemapsmcp', 'googlemaps', 'google'])
  })

  test('ignores accents, case and punctuation', () => {
    expect(brandNamesOf('  Citroën (fleet)  ')).toEqual(['citroenfleet', 'citroen'])
  })
})

describe('simpleIconNamed', () => {
  const iconsByName = simpleIconsByNameOf(simpleIcons)

  test('finds the logo of any brand Simple Icons draws, by the name of the server', () => {
    expect(simpleIconNamed('Linear', iconsByName)).toEqual({
      slug: 'linear',
      hex: '5E6AD2',
      file: '/simple-icons/linear.svg',
    })
    expect(simpleIconNamed('Stripe (production)', iconsByName)?.slug).toBe('stripe')
    expect(simpleIconNamed('sentry-mcp', iconsByName)?.slug).toBe('sentry')
  })

  test('recognises a brand by its title as well as its slug', () => {
    expect(simpleIconNamed('Google BigQuery', iconsByName)?.slug).toBe('googlebigquery')
    expect(simpleIconNamed('Hugging Face', iconsByName)?.slug).toBe('huggingface')
  })

  test('prefers the longest brand name that matches', () => {
    expect(simpleIconNamed('Google Maps', iconsByName)?.slug).toBe('googlemaps')
  })

  test('does not take a brand named only in the middle of the name', () => {
    expect(simpleIconNamed('Team Stripe', iconsByName)).toBeUndefined()
  })

  test('knows nothing of a name that is not a brand', () => {
    expect(simpleIconNamed('Billing', iconsByName)).toBeUndefined()
  })
})

describe('logoColorOf', () => {
  test('draws a logo in its brand colour', () => {
    expect(logoColorOf(siFigma)).toBe(`#${siFigma.hex}`)
  })

  test('draws a black logo in the text colour, so it shows in dark mode', () => {
    expect(logoColorOf(siVercel)).toBeUndefined()
    expect(logoColorOf(siNotion)).toBeUndefined()
  })
})
