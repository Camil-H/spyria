import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { toolPathOf } from '../apps/cli/src/tools.ts'

const repositoryRoot = new URL('../', import.meta.url).pathname
const pluginCache = join(repositoryRoot, '.check/tofu-plugins')
const tofuRoot = join(repositoryRoot, 'deploy/tofu')
const tofuPath = await toolPathOf('tofu', { folder: join(repositoryRoot, '.check/tools') })

const configurationsIn = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'tests')
    .flatMap((entry) => {
      const path = join(directory, entry.name)
      const hasConfiguration = readdirSync(path).some((file) => file.endsWith('.tf'))
      return hasConfiguration ? [path] : configurationsIn(path)
    })

const tofu = (directory: string, tofuArguments: string[]) =>
  Bun.spawnSync([tofuPath, ...tofuArguments], {
    cwd: directory,
    env: { ...process.env, TF_PLUGIN_CACHE_DIR: pluginCache, TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
    stdout: 'pipe',
    stderr: 'pipe',
  })

mkdirSync(pluginCache, { recursive: true })
const failures: string[] = []
const formatted = tofu(tofuRoot, ['fmt', '-check', '-recursive', '-diff'])
if (formatted.exitCode !== 0) failures.push(`tofu fmt: run tofu fmt -recursive deploy/tofu\n${formatted.stdout}`)
for (const directory of configurationsIn(tofuRoot)) {
  const name = directory.slice(repositoryRoot.length)
  const steps = [
    ['init', '-backend=false', '-input=false', '-lockfile=readonly', '-no-color'],
    ['validate', '-no-color'],
    ...(existsSync(join(directory, 'tests')) ? [['test', '-no-color']] : []),
  ]
  for (const step of steps) {
    const result = tofu(directory, step)
    if (result.exitCode === 0) continue
    failures.push(`${name}: tofu ${step[0]} failed\n${result.stdout}${result.stderr}`)
    break
  }
  console.log(`${failures.some((failure) => failure.startsWith(`${name}:`)) ? '✗' : '✓'} ${name}`)
}
for (const failure of failures) console.error(failure)
process.exit(failures.length === 0 ? 0 : 1)
