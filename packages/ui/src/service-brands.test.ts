import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { siFigma, siGmail, siGoogledrive, siNotion, siVercel } from 'simple-icons'
import simpleIcons from 'simple-icons/icons.json'
import {
  logoColorOf,
  serviceBrandOf,
  serviceBrands,
  simpleIconOfDomain,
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

describe('simpleIconOfDomain', () => {
  const iconsByName = simpleIconsByNameOf(simpleIcons)

  test('finds the logo of any brand Simple Icons draws, by the domain name of the server', () => {
    expect(simpleIconOfDomain('https://mcp.linear.app/mcp', iconsByName)).toEqual({
      slug: 'linear',
      hex: '5E6AD2',
      file: '/simple-icons/linear.svg',
    })
    expect(simpleIconOfDomain('https://mcp.stripe.com', iconsByName)?.slug).toBe('stripe')
    expect(simpleIconOfDomain('https://huggingface.co/mcp', iconsByName)?.slug).toBe('huggingface')
  })

  test('does not take a brand for an everyday word in the name of a server on another domain', () => {
    const everydayNames = [
      'Line items',
      'X reports',
      'C tools',
      'Go tools',
      'Swift deploy',
      'R analytics',
      'Files',
      'Target',
      'Box',
    ]
    for (const name of everydayNames) {
      const url = `https://${name.toLowerCase().replaceAll(' ', '-')}.tools.example.com/mcp`
      expect(simpleIconOfDomain(url, iconsByName)).toBeUndefined()
    }
  })

  test('takes no brand from the subdomains of a server', () => {
    expect(simpleIconOfDomain('https://files.corp.example/mcp', iconsByName)).toBeUndefined()
  })

  test('knows nothing of a server without a domain name', () => {
    expect(simpleIconOfDomain('http://10.0.0.42:8080/mcp', iconsByName)).toBeUndefined()
    expect(simpleIconOfDomain('http://localhost:3000/mcp', iconsByName)).toBeUndefined()
    expect(simpleIconOfDomain('not a url', iconsByName)).toBeUndefined()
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
