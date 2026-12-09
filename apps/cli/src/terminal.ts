type Stream = { isTTY?: boolean; columns?: number }

const styleCodes = {
  bold: [1, 22],
  dim: [2, 22],
  red: [31, 39],
  green: [32, 39],
  yellow: [33, 39],
  cyan: [36, 39],
} as const
export type Style = keyof typeof styleCodes

const maximumWidth = 100
const markerIndent = '  '

export const isStyled = (stream: Stream = process.stdout, environment = process.env) =>
  stream.isTTY === true && !environment.NO_COLOR && environment.TERM !== 'dumb'

export const paint = (style: Style, text: string, stream: Stream = process.stdout) => {
  if (!isStyled(stream)) return text
  const [open, close] = styleCodes[style]
  return `\u001b[${open}m${text}\u001b[${close}m`
}

const wrappedLineOf = (line: string, width: number, hangingIndent: string) => {
  const indent = /^ */.exec(line)?.[0] ?? ''
  const lines: string[] = []
  let current = indent
  for (const word of line.slice(indent.length).split(' ')) {
    const isLineStart = current.trim() === ''
    if (!isLineStart && current.length + 1 + word.length > width) {
      lines.push(current)
      current = `${indent}${hangingIndent}${word}`
    } else current = isLineStart ? `${current}${word}` : `${current} ${word}`
  }
  return [...lines, current]
}

export const wrapped = (text: string, width: number, hangingIndent = markerIndent) =>
  text.split('\n').flatMap((line) => wrappedLineOf(line, width, hangingIndent))

const widthOf = (stream: Stream) => (stream.columns ? Math.min(stream.columns, maximumWidth) : undefined)

const printed = (
  text: string,
  { marker, markerStyle, textStyle }: { marker?: string; markerStyle?: Style; textStyle?: Style },
  stream: Stream = process.stdout,
) => {
  const plain = marker ? `${marker} ${text}` : text
  const width = isStyled(stream) ? widthOf(stream) : undefined
  const lines = width ? wrapped(plain, width, marker?.trim() ? markerIndent : '') : [plain]
  return lines
    .map((line, index) => {
      const hasMarker = marker !== undefined && index === 0
      const body = hasMarker ? line.slice(marker.length) : line
      const styledMarker = hasMarker && markerStyle ? paint(markerStyle, marker, stream) : hasMarker ? marker : ''
      return styledMarker + (textStyle ? paint(textStyle, body, stream) : body)
    })
    .join('\n')
}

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
