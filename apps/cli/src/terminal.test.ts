import './testing/plain-output.ts'
import { expect, spyOn, test } from 'bun:test'
import { isStyled, paint, questionOf, say } from './terminal.ts'

const terminal = { isTTY: true, columns: 80 }
const pipe = { isTTY: false }

const printedBy = (print: () => void) => {
  const printed: string[] = []
  const log = spyOn(console, 'log').mockImplementation((...parts) => void printed.push(parts.join(' ')))
  try {
    print()
  } finally {
    log.mockRestore()
  }
  return printed
}

test('a long line holding a command to copy stays on one line, however narrow the terminal', () => {
  const command =
    'az vm run-command invoke --resource-group spyria-rg --name spyria-host --command-id RunShellScript --scripts @update.sh'
  const stdout = process.stdout as { isTTY?: boolean; columns?: number }
  const before = { isTTY: stdout.isTTY, columns: stdout.columns, color: process.env.NO_COLOR, term: process.env.TERM }
  Object.assign(stdout, { isTTY: true, columns: 40 })
  delete process.env.NO_COLOR
  process.env.TERM = 'xterm-256color'
  try {
    const printed = printedBy(() => say.note(`Then run there: ${command}`))
    expect(printed.map((line) => Bun.stripANSI(line))).toEqual([`  Then run there: ${command}`])
    expect(printed[0]).not.toBe(`  Then run there: ${command}`)
  } finally {
    Object.assign(stdout, { isTTY: before.isTTY, columns: before.columns })
    if (before.color === undefined) delete process.env.NO_COLOR
    else process.env.NO_COLOR = before.color
    if (before.term === undefined) delete process.env.TERM
    else process.env.TERM = before.term
  }
})

test('every line of a message with several lines sits under the text of its marker', () => {
  expect(
    printedBy(() => say.step('Create these DNS records:\n  spyria.example.com CNAME spyria.azurecontainerapps.io')),
  ).toEqual(['• Create these DNS records:\n    spyria.example.com CNAME spyria.azurecontainerapps.io'])
  expect(printedBy(() => say.note('first\nsecond'))).toEqual(['  first\n  second'])
  expect(printedBy(() => say.line('first\nsecond'))).toEqual(['first\nsecond'])
})

test('styles are applied in a terminal only, and never with NO_COLOR or a dumb terminal', () => {
  expect(isStyled(terminal, {})).toBe(true)
  expect(isStyled(pipe, {})).toBe(false)
  expect(isStyled(terminal, { NO_COLOR: '1' })).toBe(false)
  expect(isStyled(terminal, { TERM: 'dumb' })).toBe(false)
  expect(paint('bold', 'plain', pipe)).toBe('plain')
})

test('a question outside a terminal reads as before, with its default in brackets', () => {
  expect(questionOf('Azure region', 'westeurope', pipe)).toBe('Azure region [westeurope]')
  expect(questionOf('Hostname', '', pipe)).toBe('Hostname')
})
