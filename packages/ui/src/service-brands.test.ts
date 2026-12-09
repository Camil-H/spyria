import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { siFigma, siGmail, siGoogledrive, siNotion, siVercel } from 'simple-icons'
import { logoColorOf, serviceBrandOf, serviceBrands } from './service-brands.ts'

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

describe('logoColorOf', () => {
  test('draws a logo in its brand colour', () => {
    expect(logoColorOf(siFigma)).toBe(`#${siFigma.hex}`)
  })

  test('draws a black logo in the text colour, so it shows in dark mode', () => {
    expect(logoColorOf(siVercel)).toBeUndefined()
    expect(logoColorOf(siNotion)).toBeUndefined()
  })
})
