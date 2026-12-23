import { expect, test } from 'bun:test'
import { prerender } from 'react-dom/static'
import { AddHostDialog } from './AddHostDialog.tsx'

const htmlOf = async (canCreate: boolean) => {
  const { prelude } = await prerender(
    <AddHostDialog
      add={async () => undefined}
      create={canCreate ? async () => undefined : undefined}
      onClose={() => undefined}
    />,
  )
  return new Response(prelude).text()
}

test('where Spyria can create a host, Add runtime host offers it first, with its size and idle stop, next to a host on your own machine', async () => {
  const html = await htmlOf(true)
  expect(html).toContain('aria-label="Where it runs"')
  expect(html).toMatch(/checked=""[^>]*\/>Hosted by Spyria/)
  expect(html).toContain('On your own machine')
  expect(html).toContain('aria-label="Size"')
  expect(html).toContain('When idle')
  expect(html).toContain('>Create</button>')
})

test('where Spyria cannot create a host, Add runtime host only adds one on your own machine', async () => {
  const html = await htmlOf(false)
  expect(html).not.toContain('Where it runs')
  expect(html).not.toContain('Hosted by Spyria')
  expect(html).not.toContain('aria-label="Size"')
  expect(html).toContain('Host name')
  expect(html).toContain('>Add</button>')
})
