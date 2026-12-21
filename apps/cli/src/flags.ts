import { questionOf, say } from './terminal.ts'

export type Flags = { values: Record<string, string>; switches: Set<string>; positionals: string[] }

export const parseFlags = (givenArguments: readonly string[]): Flags => {
  const flags: Flags = { values: {}, switches: new Set(), positionals: [] }
  for (let index = 0; index < givenArguments.length; index++) {
    const argument = givenArguments[index] ?? ''
    if (!argument.startsWith('--')) {
      flags.positionals.push(argument)
      continue
    }
    const [name = '', inlineValue] = argument.slice(2).split(/=(.*)/s)
    const next = givenArguments[index + 1]
    if (inlineValue !== undefined) flags.values[name] = inlineValue
    else if (next !== undefined && !next.startsWith('--')) {
      flags.values[name] = next
      index++
    } else flags.switches.add(name)
  }
  return flags
}

export const secretVariables: Record<string, string> = {
  'cloudflare-token': 'SPYRIA_SETUP_CLOUDFLARE_TOKEN',
  'google-client-secret': 'SPYRIA_SETUP_GOOGLE_CLIENT_SECRET',
  'microsoft-client-secret': 'SPYRIA_SETUP_MICROSOFT_CLIENT_SECRET',
  'oidc-client-secret': 'SPYRIA_SETUP_OIDC_CLIENT_SECRET',
  'smtp-url': 'SPYRIA_SETUP_SMTP_URL',
  'host-claim-url': 'SPYRIA_SETUP_HOST_CLAIM_URL',
  'stripe-secret-key': 'SPYRIA_SETUP_STRIPE_SECRET_KEY',
  'stripe-webhook-secret': 'SPYRIA_SETUP_STRIPE_WEBHOOK_SECRET',
}

export type ProcessEnvironment = Record<string, string | undefined>
export type SecretReader = (question: string) => string

const interruptedExitCode = 130
const hiddenLineReader = [
  'stty -echo',
  "trap 'stty echo' EXIT",
  `trap 'exit ${interruptedExitCode}' INT TERM`,
  'printf "%s " "$1" >/dev/tty',
  'IFS= read -r answer',
  'printf "\\n" >/dev/tty',
  'printf "%s" "$answer"',
].join('\n')

export const hiddenAnswerTo: SecretReader = (question) => {
  if (!process.stdin.isTTY) return prompt(question) ?? ''
  const reading = Bun.spawnSync(['sh', '-c', hiddenLineReader, 'sh', questionOf(question)], {
    stdin: 'inherit',
    stdout: 'pipe',
    stderr: 'inherit',
  })
  if (reading.exitCode === interruptedExitCode) process.exit(interruptedExitCode)
  return reading.stdout.toString()
}

const listOf = (choices: readonly string[]) =>
  choices.length > 1 ? `${choices.slice(0, -1).join(', ')} or ${choices.at(-1)}` : (choices[0] ?? '')

export const askerOf = (
  flags: Flags,
  isUnattended = flags.switches.has('unattended'),
  environment: ProcessEnvironment = process.env,
  readSecret: SecretReader = hiddenAnswerTo,
) => {
  for (const [name, variable] of Object.entries(secretVariables))
    if (flags.values[name] !== undefined || flags.switches.has(name))
      throw new Error(`--${name} would leave a secret in your shell history and process list: set ${variable} instead`)
  const secretFromEnvironment = (name: string) => environment[secretVariables[name] ?? '']?.trim() ?? ''
  const ask = (name: string, question: string, fallback = '') => {
    const given = flags.values[name]
    if (given !== undefined) return given.trim()
    if (isUnattended) return fallback
    return (prompt(questionOf(question, fallback)) ?? '').trim() || fallback
  }
  const choose = <Choice extends string>(
    name: string,
    question: string,
    choices: readonly Choice[],
    fallback: Choice,
  ) => {
    const answer = ask(name, `${question} (${listOf(choices)})`, fallback)
    if (!choices.includes(answer as Choice)) throw new Error(`--${name} must be ${listOf(choices)}`)
    return answer as Choice
  }
  const require = (name: string, question: string, fallback = '') => {
    const answer = ask(name, question, fallback)
    if (answer === '') throw new Error(`--${name} is required`)
    return answer
  }
  const secret = (name: string, question: string, saved = '') => {
    const fromEnvironment = secretFromEnvironment(name)
    if (fromEnvironment) say.note(`Using ${secretVariables[name]} from the environment`)
    if (fromEnvironment || isUnattended) return fromEnvironment || saved
    return readSecret(question).trim() || saved
  }
  const requireSecret = (name: string, question: string) => {
    const answer = secret(name, question)
    if (answer === '') throw new Error(`${secretVariables[name]} is required`)
    return answer
  }
  const given = (name: string) => flags.values[name] !== undefined || secretFromEnvironment(name) !== ''
  return { ask, choose, require, given, secret, requireSecret }
}

export const composeArgumentsOf = (afterCommand: readonly string[]) => {
  const folderAt = afterCommand.findIndex((argument) => argument === '--folder' || argument.startsWith('--folder='))
  if (folderAt === -1) return [...afterCommand]
  const width = afterCommand[folderAt]?.includes('=') ? 1 : 2
  return afterCommand.toSpliced(folderAt, width)
}
