import { expect, test } from 'bun:test'
import { isPrivateAddress, publicOnlyFetch } from './public-fetch.ts'

test.each([
  ['127.0.0.1', true],
  ['10.2.3.4', true],
  ['172.20.0.5', true],
  ['192.168.1.10', true],
  ['169.254.169.254', true],
  ['100.100.0.1', true],
  ['0.0.0.0', true],
  ['::1', true],
  ['::', true],
  ['fd12::1', true],
  ['fe80::1', true],
  ['::ffff:127.0.0.1', true],
  ['8.8.8.8', false],
  ['142.250.74.78', false],
  ['2607:f8b0:4004:c1b::64', false],
])('%s is private: %p', (address, isPrivate) => {
  expect(isPrivateAddress(address)).toBe(isPrivate)
})

test("a tool server's metadata is never read from a private address", async () => {
  for (const address of [
    'http://localhost:4883/mcp',
    'http://127.0.0.1/mcp',
    'http://[::1]/mcp',
    'http://10.0.0.1/mcp',
    'file:///etc/hostname',
    'data:text/plain,secret',
  ])
    expect(await publicOnlyFetch(address, {}).catch((error: Error) => error.message)).toBe(
      'A tool server address must be public',
    )
})
