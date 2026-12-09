import { htmlTextOf } from '../html-text.ts'
import type { Mail } from './mailer.ts'

type GuestEmailCodeMail = {
  to: string
  code: string
  hostname: string
  workspaceNames: readonly string[]
  minutes: number
}

export const guestEmailCodeMailOf = ({ to, code, hostname, workspaceNames, minutes }: GuestEmailCodeMail): Mail => {
  const groupedCode = `${code.slice(0, 4)} ${code.slice(4)}`
  const paragraphs = [
    `Your code to sign in to Spyria at ${hostname} as a guest of ${workspaceNames.join(', ')}:`,
    groupedCode,
    `Type it in the sign-in window where you asked for it. It is valid ${minutes} minutes and works once.`,
    'If you did not ask for it, ignore this email: nobody can sign in without the code.',
  ]
  return {
    to,
    subject: 'Your Spyria sign-in code',
    text: paragraphs.join('\n\n'),
    html: `<!doctype html><meta charset="utf-8">${paragraphs
      .map((paragraph) =>
        paragraph === groupedCode
          ? `<p style="font:600 28px ui-monospace,monospace;letter-spacing:4px">${htmlTextOf(paragraph)}</p>`
          : `<p style="font:16px system-ui,sans-serif">${htmlTextOf(paragraph)}</p>`,
      )
      .join('')}`,
  }
}
