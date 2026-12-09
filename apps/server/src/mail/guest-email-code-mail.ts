import { readFileSync } from 'node:fs'
import { htmlTextOf } from '../html-text.ts'
import type { Mail } from './mailer.ts'

type GuestEmailCodeMail = {
  to: string
  code: string
  hostname: string
  workspaceNames: readonly string[]
  minutes: number
}

const logoCid = 'spyria-logo'
const spyriaLogo = readFileSync(new URL('./spyria-logo.png', import.meta.url))
const sansFonts =
  "'Outfit Variable', Outfit, system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif"
const monoFonts = "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace"
const light = {
  app: '#f7f8fb',
  raised: '#ffffff',
  line: '#dfe2ed',
  ink: '#1f2125',
  muted: '#6a6f7f',
  callout: '#fff3c0',
  calloutEdge: '#dcc257',
  calloutInk: '#2d2812',
}
const dark = {
  app: '#0d0d0f',
  raised: '#222328',
  line: '#2c2e34',
  ink: '#ebedf3',
  muted: '#9a9ca2',
  callout: '#38352a',
  calloutEdge: '#746939',
  calloutInk: '#ffe165',
}

const darkModeStyle = `@media (prefers-color-scheme: dark) {
  .spyria-app { background-color: ${dark.app} !important; }
  .spyria-card { background-color: ${dark.raised} !important; border-color: ${dark.line} !important; }
  .spyria-ink { color: ${dark.ink} !important; }
  .spyria-muted { color: ${dark.muted} !important; }
  .spyria-code { background-color: ${dark.callout} !important; border-color: ${dark.calloutEdge} !important; color: ${dark.calloutInk} !important; }
}`

const bodyText = (text: string, colorClass: 'spyria-ink' | 'spyria-muted') =>
  `<p class="${colorClass}" style="margin:0 0 16px;font-family:${sansFonts};font-size:14px;line-height:20px;color:${colorClass === 'spyria-ink' ? light.ink : light.muted}">${htmlTextOf(text)}</p>`

export const guestEmailCodeMailOf = ({ to, code, hostname, workspaceNames, minutes }: GuestEmailCodeMail): Mail => {
  const subject = 'Your Spyria sign-in code'
  const heading = 'Your sign-in code'
  const groupedCode = `${code.slice(0, 4)} ${code.slice(4)}`
  const intro = `Your code to sign in to Spyria at ${hostname} as a guest of ${workspaceNames.join(', ')}:`
  const usage = `Type it in the sign-in window where you asked for it. It is valid ${minutes} minutes and works once.`
  const ignore = 'If you did not ask for it, ignore this email: nobody can sign in without the code.'
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${subject}</title>
<style>${darkModeStyle}</style>
</head>
<body class="spyria-app" style="margin:0;padding:0;background-color:${light.app}">
<table role="presentation" class="spyria-app" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${light.app}">
<tr><td align="center" style="padding:32px 16px">
<table role="presentation" class="spyria-card" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;background-color:${light.raised};border:1px solid ${light.line};border-radius:16px">
<tr><td style="padding:32px">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px">
<tr>
<td style="vertical-align:middle"><img src="cid:${logoCid}" width="32" height="32" alt="" style="display:block;border:0;border-radius:7px"></td>
<td class="spyria-ink" style="vertical-align:middle;padding-left:12px;font-family:${sansFonts};font-size:18px;line-height:28px;font-weight:600;color:${light.ink}">Spyria</td>
</tr>
</table>
<h1 class="spyria-ink" style="margin:0 0 8px;font-family:${sansFonts};font-size:24px;line-height:32px;font-weight:600;color:${light.ink}">${heading}</h1>
${bodyText(intro, 'spyria-ink')}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px">
<tr><td class="spyria-code" align="center" style="padding:16px;background-color:${light.callout};border:1px solid ${light.calloutEdge};border-radius:8px;font-family:${monoFonts};font-size:32px;line-height:40px;font-weight:600;letter-spacing:6px;color:${light.calloutInk}">${groupedCode}</td></tr>
</table>
${bodyText(usage, 'spyria-ink')}
${bodyText(ignore, 'spyria-muted')}
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`
  return {
    to,
    subject,
    text: [heading, intro, groupedCode, usage, ignore].join('\n\n'),
    html,
    attachments: [{ cid: logoCid, filename: 'spyria.png', contentType: 'image/png', content: spyriaLogo }],
  }
}
