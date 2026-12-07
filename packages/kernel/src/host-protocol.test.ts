import { expect, test } from 'bun:test'
import { minimumHostProtocol, takesRuntimeWork } from './host-protocol.ts'

test('only an online host at or above the minimum protocol takes runtime work, so one connected only to be updated takes none', () => {
  expect(takesRuntimeWork({ status: 'online', protocolVersion: minimumHostProtocol })).toBe(true)
  expect(takesRuntimeWork({ status: 'online', protocolVersion: minimumHostProtocol - 1 })).toBe(false)
  expect(takesRuntimeWork({ status: 'offline', protocolVersion: minimumHostProtocol })).toBe(false)
  expect(takesRuntimeWork({ status: 'waiting', protocolVersion: minimumHostProtocol })).toBe(false)
})
