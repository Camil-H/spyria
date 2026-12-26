import { expect, test } from 'bun:test'
import { fetchFromPublicAddresses, isPrivateAddress, publicOnlyFetch } from './public-fetch.ts'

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

const serverAnswering = (reply: string) => {
  const connections: string[] = []
  const server = Bun.listen({
    hostname: '0.0.0.0',
    port: 0,
    socket: {
      open: (socket) => {
        connections.push(socket.localAddress)
      },
      data: (socket) => {
        socket.end(reply)
      },
    },
  })
  return { connections, port: server.port, [Symbol.dispose]: () => server.stop(true) }
}

const loopbackPolicy = (answers: string[][], privateAddress = '127.0.0.2') => {
  const lookups: string[] = []
  return {
    lookups,
    fetch: fetchFromPublicAddresses({
      resolveAddresses: async (hostname) => {
        lookups.push(hostname)
        return (answers[lookups.length - 1] ?? answers.at(-1) ?? []).map((address) => ({ address, family: 4 }))
      },
      isPrivate: (address) => address === privateAddress,
    }),
  }
}

const okReply = 'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}'

test('a tool server is reached at the address that was checked, never at one resolved again', async () => {
  using server = serverAnswering(okReply)
  const policy = loopbackPolicy([['127.0.0.1'], ['127.0.0.2']])
  const answer = await policy.fetch(`http://rebinding.test:${server.port}/mcp`, {})
  expect(await answer.json()).toEqual({})
  expect(policy.lookups).toEqual(['rebinding.test'])
  expect(server.connections).toEqual(['127.0.0.1'])
})

test('a tool server whose name resolves to any private address is refused before connecting', async () => {
  using server = serverAnswering(okReply)
  const policy = loopbackPolicy([['127.0.0.1', '127.0.0.2']])
  expect(
    await policy.fetch(`http://rebinding.test:${server.port}/mcp`, {}).catch((error: Error) => error.message),
  ).toBe('A tool server address must be public')
  expect(server.connections).toEqual([])
})

test.each([
  ['a status outside 200 to 599', 'HTTP/1.1 999 Unknown\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}'],
  ['a protocol switch', 'HTTP/1.1 101 Switching Protocols\r\nupgrade: other\r\nconnection: upgrade\r\n\r\n'],
])('a tool server answering with %s is refused', async (_case, reply) => {
  using server = serverAnswering(reply)
  const policy = loopbackPolicy([['127.0.0.1']])
  await expect(policy.fetch(`http://odd.test:${server.port}/mcp`, {})).rejects.toThrow()
})
