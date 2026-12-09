export type CapturedMail = { from: string; to: string; subject: string; text: string; html: string }

type MimePart = { headers: Map<string, string>; body: string }
type SmtpSession = { buffer: string; data: string[] | null }

const headerBlockEnd = '\r\n\r\n'

const mimePartOf = (raw: string): MimePart => {
  const end = raw.indexOf(headerBlockEnd)
  const headerLines = raw
    .slice(0, end)
    .replace(/\r\n[ \t]+/g, ' ')
    .split('\r\n')
  const headers = new Map(
    headerLines.map((line) => [
      line.slice(0, line.indexOf(':')).toLowerCase(),
      line.slice(line.indexOf(':') + 1).trim(),
    ]),
  )
  return { headers, body: raw.slice(end + headerBlockEnd.length) }
}

const decodedBodyOf = ({ headers, body }: MimePart) => {
  const encoding = headers.get('content-transfer-encoding')?.toLowerCase()
  if (encoding === 'base64') return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8')
  if (encoding !== 'quoted-printable') return body
  const bytes = Array.from(body.replace(/=\r\n/g, '').matchAll(/=([0-9A-F]{2})|[\s\S]/g), ([match, hex]) =>
    hex ? Number.parseInt(hex, 16) : match.charCodeAt(0),
  )
  return Buffer.from(bytes).toString('utf8')
}

const leafPartsOf = (part: MimePart): MimePart[] => {
  const boundary = part.headers.get('content-type')?.match(/boundary="?([^";]+)"?/)?.[1]
  if (!boundary) return [part]
  return part.body
    .split(`--${boundary}`)
    .slice(1, -1)
    .flatMap((section) => leafPartsOf(mimePartOf(section.replace(/^\r\n/, ''))))
}

const capturedMailOf = (message: string): CapturedMail => {
  const mail = mimePartOf(message)
  const bodyOfType = (type: string) => {
    const part = leafPartsOf(mail).find((leaf) => leaf.headers.get('content-type')?.startsWith(type))
    return part ? decodedBodyOf(part).replace(/\r\n$/, '') : ''
  }
  return {
    from: mail.headers.get('from') ?? '',
    to: mail.headers.get('to') ?? '',
    subject: mail.headers.get('subject') ?? '',
    text: bodyOfType('text/plain'),
    html: bodyOfType('text/html'),
  }
}

const plainCredentialsOf = (user: string, password: string) =>
  Buffer.from(`\u0000${user}\u0000${password}`).toString('base64')

export const startFakeSmtp = (credentials?: { user: string; password: string }) => {
  const mails: CapturedMail[] = []
  const greetingReply = credentials ? '250-fake-smtp\r\n250 AUTH PLAIN' : '250 fake-smtp'
  const replyTo = (line: string) => {
    const command = line.split(' ')[0]?.toUpperCase()
    if (command === 'EHLO') return greetingReply
    if (command === 'AUTH') {
      const isAccepted =
        credentials && line.split(' ')[2] === plainCredentialsOf(credentials.user, credentials.password)
      return isAccepted ? '235 accepted' : '535 refused'
    }
    if (command === 'DATA') return '354 end with .'
    if (command === 'QUIT') return '221 bye'
    return '250 ok'
  }
  const server = Bun.listen<SmtpSession>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open: (socket) => {
        socket.data = { buffer: '', data: null }
        socket.write('220 fake-smtp\r\n')
      },
      data: (socket, chunk) => {
        const session = socket.data
        session.buffer += chunk.toString()
        for (let end = session.buffer.indexOf('\r\n'); end >= 0; end = session.buffer.indexOf('\r\n')) {
          const line = session.buffer.slice(0, end)
          session.buffer = session.buffer.slice(end + 2)
          if (session.data && line !== '.') {
            session.data.push(line.startsWith('..') ? line.slice(1) : line)
            continue
          }
          if (session.data) {
            mails.push(capturedMailOf(session.data.join('\r\n')))
            session.data = null
            socket.write('250 queued\r\n')
            continue
          }
          if (/^DATA$/i.test(line)) session.data = []
          socket.write(`${replyTo(line)}\r\n`)
          if (/^QUIT$/i.test(line)) socket.end()
        }
      },
    },
  })
  return { port: server.port, mails, stop: () => server.stop(true) }
}
