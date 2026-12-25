import { expect, test } from 'bun:test'
import { shardOf, timingsOfJunit } from './integration-shards.ts'

const timings = { 'a.ts': 50, 'b.ts': 30, 'c.ts': 20, 'd.ts': 10, 'e.ts': 10 }
const files = Object.keys(timings)

test('every file runs in exactly one shard, and the shards balance by past time, longest first', () => {
  const shards = [1, 2].map((shard) => shardOf(files, timings, shard, 2))
  expect(shards).toEqual([
    ['a.ts', 'd.ts'],
    ['b.ts', 'c.ts', 'e.ts'],
  ])
  expect(shards.flat().toSorted()).toEqual(files)
})

test('a file with no past time counts as the median file, and a file listed twice runs once', () => {
  const shards = [1, 2, 3].map((shard) => shardOf(['new.ts', 'a.ts', 'a.ts', 'b.ts'], timings, shard, 3))
  expect(shards).toEqual([['a.ts'], ['b.ts'], ['new.ts']])
})

test('a shard past the files it can get runs nothing', () => {
  expect(shardOf(['a.ts'], timings, 2, 4)).toEqual([])
})

test('the timings of a JUnit report are the time of each file, to a tenth of a second, not of its describe blocks', () => {
  const xml = `<testsuites><testsuite name="x" file="apps/server/src/x.integration.test.ts" time="12.345"><testsuite name="group" file="apps/server/src/x.integration.test.ts" line="3" time="1.5"></testsuite></testsuite><testsuite name="y &amp; z" file="y.ts" time="0.04"></testsuite></testsuites>`
  expect(timingsOfJunit(xml)).toEqual({ 'apps/server/src/x.integration.test.ts': 12.3, 'y.ts': 0 })
})
