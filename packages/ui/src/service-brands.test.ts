import { describe, expect, test } from 'bun:test'
import { siGmail, siGoogledrive, siNotion } from 'simple-icons'
import { serviceBrandOf } from './service-brands.ts'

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

  test('knows a service whose logo it cannot show', () => {
    expect(serviceBrandOf('Team chat', 'https://mcp.slack.com/mcp')).toMatchObject({ names: ['slack'], logo: null })
  })

  test('knows nothing of an unknown server', () => {
    expect(serviceBrandOf('Billing', 'https://billing.internal.example/mcp')).toBeUndefined()
  })
})
