import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const waitFor = async (isDone: () => boolean) => {
  for (const deadline = Date.now() + 5000; !isDone() && Date.now() < deadline; ) await Bun.sleep(5)
}

export const nextFrameOf = async <Frame extends Record<string, unknown>>(sent: Frame[], type: string) => {
  await waitFor(() => sent.some((frame) => frame.type === type))
  const index = sent.findIndex((frame) => frame.type === type)
  if (index < 0) throw new Error(`No ${type} frame`)
  return sent.splice(index, 1)[0] as Frame
}

const gitIn = (directory: string, ...args: string[]) => {
  const run = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    cwd: directory,
    stderr: 'pipe',
  })
  if (!run.success) throw new Error(run.stderr.toString())
  return run.stdout
}

export const bundleOfCommits = (commits: Record<string, string>[], { since = 0, message = 'change' } = {}) => {
  const directory = mkdtempSync(join(tmpdir(), 'bundle-'))
  try {
    gitIn(directory, 'init', '-q', '-b', 'work')
    for (const files of commits) {
      for (const [path, content] of Object.entries(files)) writeFileSync(join(directory, path), content)
      gitIn(directory, 'add', '.')
      gitIn(directory, 'commit', '-q', '-m', message)
    }
    const leftOut = since > 0 ? [`^work~${commits.length - since}`] : []
    return Buffer.from(gitIn(directory, 'bundle', 'create', '-q', '-', 'refs/heads/work', ...leftOut))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}
