import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const skippedNames = ['tests', '.terraform', '.terraform.lock.hcl']

const filesUnder = (root: string, directory = root): string[] =>
  readdirSync(directory, { withFileTypes: true })
    .filter((entry) => !skippedNames.includes(entry.name))
    .flatMap((entry) => {
      const path = join(directory, entry.name)
      return entry.isDirectory() ? filesUnder(root, path) : [relative(root, path)]
    })

export const tofuBundleOf = (root: string) => ({
  files: Object.fromEntries(
    filesUnder(root)
      .toSorted()
      .map((path) => [path, readFileSync(join(root, path), 'utf8')]),
  ),
})

if (import.meta.main) {
  const [output = 'spyria-tofu.json'] = process.argv.slice(2)
  writeFileSync(output, JSON.stringify(tofuBundleOf(new URL('../deploy/tofu', import.meta.url).pathname)))
}
