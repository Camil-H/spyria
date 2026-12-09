import { expect, test } from 'bun:test'
import { isStyled, paint, questionOf, wrapped } from './terminal.ts'

const terminal = { isTTY: true, columns: 80 }
const pipe = { isTTY: false }

test('long text wraps at word boundaries under a hanging indent, keeping the indent of each line', () => {
  expect(wrapped('• one two three four', 10)).toEqual(['• one two', '  three', '  four'])
  expect(wrapped('Create these:\n  name CNAME value', 12)).toEqual(['Create', '  these:', '  name CNAME', '    value'])
})

test('a word longer than the width stays whole on its own line', () => {
  expect(wrapped('see https://example.com/a/very/long/path now', 12)).toEqual([
    'see',
    '  https://example.com/a/very/long/path',
    '  now',
  ])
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
