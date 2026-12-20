import { expect, test } from 'bun:test'
import { cloudInitTemplate, renderCloudInit } from './cloud-init.ts'

test('the template OpenTofu uses for the install host has only the values a created host fills in', async () => {
  const names = [...(await cloudInitTemplate()).matchAll(/\$\{([a-z_]+)\}/g)].map(([, name]) => name)
  expect(new Set(names)).toEqual(new Set(['name', 'claim_url', 'host_image']))
})

test('a created host starts the host image of this Spyria with its claim URL', async () => {
  const rendered = renderCloudInit(await cloudInitTemplate(), {
    name: 'spyria',
    claim_url: 'https://spyria.example.com/h/CODE',
    host_image: 'ghcr.io/spyria/spyria-host:1.5.0',
  })
  expect(rendered).not.toContain('${')
  expect(rendered).toContain('--name spyria-host')
  expect(rendered).toContain('ghcr.io/spyria/spyria-host:1.5.0 https://spyria.example.com/h/CODE')
})
