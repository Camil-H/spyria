import { expect, test } from 'bun:test'
import { posix } from 'node:path'
import { tofuBundleOf } from './tofu-bundle.ts'

test('the OpenTofu bundle of a release holds every example and module file, without tests or local state', () => {
  const { files } = tofuBundleOf(new URL('../deploy/tofu', import.meta.url).pathname)
  const paths = Object.keys(files)
  for (const cloud of ['aws', 'azure', 'gcp']) {
    expect(paths).toContain(`examples/${cloud}/main.tf`)
    expect(paths).toContain(`modules/${cloud}/control-plane/upgrade.tf`)
  }
  expect(paths).toContain('modules/shared/settings/main.tf')
  expect(paths.some((path) => path.includes('/tests/') || path.includes('.terraform'))).toBe(false)
  expect(files['examples/aws/main.tf']).toContain('module "control_plane"')
})

test('every file a module of the bundle reads is inside the bundle', () => {
  const { files } = tofuBundleOf(new URL('../deploy/tofu', import.meta.url).pathname)
  const readPaths = Object.entries(files).flatMap(([path, content]) =>
    [...content.matchAll(/\$\{path\.module\}\/([^"]+)"/g)].map((match) =>
      posix.normalize(posix.join(posix.dirname(path), match[1] as string)),
    ),
  )
  expect(readPaths).toContain('modules/shared/settings/bifrost.json')
  expect(readPaths.filter((path) => !(path in files))).toEqual([])
})
