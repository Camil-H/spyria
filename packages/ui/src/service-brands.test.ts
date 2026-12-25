import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { siFigma, siGmail, siGoogledrive, siNotion, siVercel } from 'simple-icons'
import simpleIcons from 'simple-icons/icons.json'
import {
  logoColorOf,
  serviceBrandOf,
  serviceBrands,
  simpleIconOfDomain,
  simpleIconsBySlugOf,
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
  const iconsBySlug = simpleIconsBySlugOf(Object.fromEntries(simpleIcons.map(({ slug, hex }) => [slug, hex])))

  test('finds the logo of any brand Simple Icons draws, when the server is on a domain of that brand', () => {
    expect(simpleIconOfDomain('https://mcp.linear.app/mcp', iconsBySlug)).toEqual({
      slug: 'linear',
      hex: '5E6AD2',
      file: '/simple-icons/linear.svg',
    })
    expect(simpleIconOfDomain('https://mcp.stripe.com', iconsBySlug)?.slug).toBe('stripe')
    expect(simpleIconOfDomain('https://huggingface.co/mcp', iconsBySlug)?.slug).toBe('huggingface')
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
      expect(simpleIconOfDomain(url, iconsBySlug)).toBeUndefined()
    }
  })

  test('does not show the logo of the platform that hosts or tunnels to a server', () => {
    const hostedServers = [
      'https://billing-mcp.vercel.app/mcp',
      'https://billing.netlify.app/mcp',
      'https://team.github.io/mcp',
      'https://a1b2c3.ngrok.io/mcp',
      'https://billing.up.railway.app/mcp',
      'https://billing.railway.app/mcp',
      'https://billing.deno.dev/mcp',
      'https://billing.replit.app/mcp',
      'https://billing.glitch.me/mcp',
      'https://script.google.com/macros/s/abc/exec',
    ]
    for (const url of hostedServers) expect(simpleIconOfDomain(url, iconsBySlug)).toBeUndefined()
  })

  test('does not read a two-part country ending as the domain name', () => {
    const countryEndings = [
      'https://mcp.example.net.au/mcp',
      'https://mcp.example.org.uk/mcp',
      'https://example.co.uk/mcp',
      'https://mcp.example.com.au/mcp',
      'https://mcp.example.co.jp/mcp',
      'https://mcp.net.au/mcp',
      'https://mcp.org.uk/mcp',
    ]
    for (const url of countryEndings) expect(simpleIconOfDomain(url, iconsBySlug)).toBeUndefined()
  })

  test('does not show the logo of a hosting platform for a deployment named mcp on it', () => {
    const deploymentsNamedMcp = [
      'https://mcp.vercel.app/mcp',
      'https://mcp.netlify.app/mcp',
      'https://mcp.github.io/mcp',
      'https://mcp.ngrok.io/mcp',
      'https://mcp.deno.dev/mcp',
      'https://mcp.glitch.me/mcp',
      'https://mcp.replit.app/mcp',
      'https://mcp.railway.app/mcp',
    ]
    for (const url of deploymentsNamedMcp) expect(simpleIconOfDomain(url, iconsBySlug)).toBeUndefined()
  })

  test('takes no brand from any other subdomain of a server', () => {
    expect(simpleIconOfDomain('https://files.corp.example/mcp', iconsBySlug)).toBeUndefined()
    expect(simpleIconOfDomain('https://tools.linear.app/mcp', iconsBySlug)).toBeUndefined()
  })

  test('matches the slug of a brand, not its title written without accents', () => {
    expect(simpleIconOfDomain('https://mcp.rt.com/mcp', iconsBySlug)).toBeUndefined()
    expect(simpleIconOfDomain('https://mcp.rte.ie/mcp', iconsBySlug)?.slug).toBe('rte')
  })

  test('knows nothing of a server without a domain name', () => {
    expect(simpleIconOfDomain('http://10.0.0.42:8080/mcp', iconsBySlug)).toBeUndefined()
    expect(simpleIconOfDomain('http://localhost:3000/mcp', iconsBySlug)).toBeUndefined()
    expect(simpleIconOfDomain('not a url', iconsBySlug)).toBeUndefined()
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
