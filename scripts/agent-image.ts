import { existsSync, readFileSync } from 'node:fs'
import { harnessIds, installScriptOf } from '../apps/host/src/harnesses.ts'
import { pruneBuildCache } from './build-cache.ts'
import { checkLicenses } from './check-licenses.ts'

const agentDirectory = new URL('../apps/agent/', import.meta.url).pathname
const imageIdFile = `${agentDirectory}image-id`
const testHarnessesVolume = 'spyria-test-harnesses'
const run = (command: string[], directory = agentDirectory) => {
  const result = Bun.spawnSync(command, { cwd: directory, stdout: 'pipe', stderr: 'inherit' })
  if (result.exitCode !== 0) process.exit(result.exitCode)
  return result.stdout.toString().trim()
}

const fillTestHarnesses = (image: string) => {
  for (const harness of harnessIds)
    run([
      ...['docker', 'run', '--rm', '--user', '10001:10001', '--read-only', '--tmpfs', '/tmp'],
      ...['--tmpfs', '/home/spyria:uid=10001,gid=10001,mode=0700'],
      ...['--mount', `type=volume,src=${testHarnessesVolume},dst=/harnesses`, '--entrypoint', 'sh', image],
      ...['-c', installScriptOf(harness, '')],
    ])
}

const removeReplacedImage = (previousImage: string, image: string) => {
  if (previousImage === image || Bun.spawnSync(['docker', 'image', 'inspect', previousImage]).exitCode !== 0) return
  const removed = Bun.spawnSync(['docker', 'image', 'rm', previousImage], { stdout: 'ignore', stderr: 'pipe' })
  if (removed.exitCode !== 0)
    console.log(`Kept the previous image ${previousImage}: ${removed.stderr.toString().trim()}`)
}

const githubActionsCacheBuilder = 'spyria-agent-cache'
const imageBuildCommand = () => {
  const imageOutput = ['--pull', '--iidfile', 'image-id', '-t', 'spyria-agent:dev', '.']
  if (process.env.SPYRIA_BUILD_CACHE !== 'gha') return ['docker', 'build', ...imageOutput]
  if (Bun.spawnSync(['docker', 'buildx', 'inspect', githubActionsCacheBuilder]).exitCode !== 0)
    run(['docker', 'buildx', 'create', '--name', githubActionsCacheBuilder, '--driver', 'docker-container'])
  return [
    ...['docker', 'buildx', 'build', '--builder', githubActionsCacheBuilder, '--load'],
    ...['--cache-from', 'type=gha,scope=agent', '--cache-to', 'type=gha,mode=max,scope=agent'],
    ...imageOutput,
  ]
}

const build = () => {
  const previousImage = existsSync(imageIdFile) ? readFileSync(imageIdFile, 'utf8').trim() : ''
  const architecture = run(['docker', 'info', '--format', '{{.Architecture}}']) === 'aarch64' ? 'arm64' : 'x64'
  run([
    ...['bun', 'build', '--compile', '--minify', `--target=bun-linux-${architecture}`],
    ...['src/main.ts', '--outfile', 'dist/spyria-agent'],
  ])
  run(imageBuildCommand())
  const image = readFileSync(imageIdFile, 'utf8').trim()
  removeReplacedImage(previousImage, image)
  pruneBuildCache()
  if (!checkLicenses(image)) process.exit(1)
  fillTestHarnesses(image)
  console.log(`Spyria runtime image ${image}`)
}

if (process.argv[2] === 'build') build()
else throw new Error('Usage: agent-image.ts build')
