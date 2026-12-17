type Stream = { isTTY?: boolean }

const styleCodes = {
  bold: [1, 22],
  dim: [2, 22],
  red: [31, 39],
  green: [32, 39],
  yellow: [33, 39],
  cyan: [36, 39],
} as const
export type Style = keyof typeof styleCodes

const markerIndent = '  '

export const isStyled = (stream: Stream = process.stdout, environment = process.env) =>
  stream.isTTY === true && !environment.NO_COLOR && environment.TERM !== 'dumb'

export const paint = (style: Style, text: string, stream: Stream = process.stdout) => {
  if (!isStyled(stream)) return text
  const [open, close] = styleCodes[style]
  return `\u001b[${open}m${text}\u001b[${close}m`
}

const printed = (
  text: string,
  { marker, markerStyle, textStyle }: { marker?: string; markerStyle?: Style; textStyle?: Style },
  stream: Stream = process.stdout,
) =>
  text
    .split('\n')
    .map((line, index) => {
      const lead = marker === undefined ? '' : index === 0 ? `${marker} ` : markerIndent
      const styledLead = index === 0 && marker && markerStyle ? `${paint(markerStyle, marker, stream)} ` : lead
      return styledLead + (textStyle ? paint(textStyle, line, stream) : line)
    })
    .join('\n')

export const say = {
  title: (text: string) => console.log(`\n${printed(text, { textStyle: 'bold' })}\n`),
  line: (text: string) => console.log(printed(text, {})),
  blank: () => console.log(''),
  step: (text: string) => console.log(printed(text, { marker: '•', markerStyle: 'cyan' })),
  note: (text: string) => console.log(printed(text, { marker: ' ', textStyle: 'dim' })),
  warn: (text: string) => console.log(printed(text, { marker: '!', markerStyle: 'yellow' })),
  success: (text: string) => console.log(printed(text, { marker: '✓', markerStyle: 'green' })),
  problem: (text: string) => console.log(printed(text, { marker: '✗', markerStyle: 'red' })),
  error: (text: string) => console.error(printed(text, { marker: '✗', markerStyle: 'red' }, process.stderr)),
}

export const questionOf = (question: string, fallback = '', stream: Stream = process.stdout) => {
  if (!isStyled(stream)) return fallback ? `${question} [${fallback}]` : question
  const asked = printed(question, { marker: '?', markerStyle: 'cyan', textStyle: 'bold' }, stream)
  return fallback ? `${asked} ${paint('dim', `[${fallback}]`, stream)}` : asked
}

export const tableLinesOf = (headings: readonly string[], rows: readonly (readonly string[])[]) => {
  const widths = headings.map((heading, column) =>
    Math.max(heading.length, ...rows.map((row) => row[column]?.length ?? 0)),
  )
  const lineOf = (cells: readonly string[]) =>
    cells
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join('  ')
      .trimEnd()
  return [lineOf(headings), ...rows.map(lineOf)]
}
