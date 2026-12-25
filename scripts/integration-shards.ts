import { readFileSync, writeFileSync } from 'node:fs'

type Timings = Record<string, number>

export const timingsFile = new URL('../tests/integration-timings.json', import.meta.url).pathname

const medianOf = (values: number[]) => values.toSorted((first, second) => first - second)[values.length >> 1] ?? 1

export const shardOf = (files: string[], timings: Timings, shard: number, shardCount: number) => {
  const unknownFileSeconds = medianOf(Object.values(timings))
  const secondsOf = (file: string) => timings[file] ?? unknownFileSeconds
  const shards = Array.from({ length: shardCount }, () => ({ seconds: 0, files: [] as string[] }))
  const longestFirst = [...new Set(files)].toSorted(
    (first, second) => secondsOf(second) - secondsOf(first) || first.localeCompare(second),
  )
  for (const file of longestFirst) {
    const lightest = shards.reduce((lightest, candidate) =>
      candidate.seconds < lightest.seconds ? candidate : lightest,
    )
    lightest.seconds += secondsOf(file)
    lightest.files.push(file)
  }
  return shards[shard - 1]?.files.toSorted() ?? []
}

export const readTimings = (): Timings => JSON.parse(readFileSync(timingsFile, 'utf8'))

const entities: Record<string, string> = { '&quot;': '"', '&apos;': "'", '&lt;': '<', '&gt;': '>', '&amp;': '&' }
const unescapeXml = (text: string) => text.replace(/&(quot|apos|lt|gt|amp);/g, (entity) => entities[entity] ?? entity)
const attributeOf = (tag: string, name: string) => unescapeXml(new RegExp(` ${name}="([^"]*)"`).exec(tag)?.[1] ?? '')

export const timingsOfJunit = (xml: string): Timings =>
  Object.fromEntries(
    [...xml.matchAll(/<testsuite [^>]*>/g)]
      .filter(([tag]) => !/ line="/.test(tag))
      .map(([tag]) => [
        attributeOf(tag, 'file').replace(/^\.\//, ''),
        Math.round(Number(attributeOf(tag, 'time')) * 10) / 10,
      ]),
  )

if (import.meta.main) {
  const [command, ...junitFiles] = process.argv.slice(2)
  if (command !== 'save' || junitFiles.length === 0)
    throw new Error('Usage: bun scripts/integration-shards.ts save <junit.xml>...')
  const timings = Object.assign({}, ...junitFiles.map((file) => timingsOfJunit(readFileSync(file, 'utf8'))))
  const sorted = Object.fromEntries(
    Object.entries(timings).toSorted(([first], [second]) => first.localeCompare(second)),
  )
  writeFileSync(timingsFile, `${JSON.stringify(sorted, null, 2)}\n`)
  console.log(`Saved the timings of ${Object.keys(sorted).length} integration files to ${timingsFile}`)
}
