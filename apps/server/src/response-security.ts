import { createHash } from 'node:crypto'
import type { MiddlewareHandler } from 'hono'

const inlineScriptPattern = /<script>([\s\S]*?)<\/script>/g
const strictTransportSecurity = 'max-age=31536000'

const scriptHashOf = (script: string) => `'sha256-${createHash('sha256').update(script).digest('base64')}'`

export const pagePolicyOf = (html: string) => {
  const scriptHashes = [...html.matchAll(inlineScriptPattern)].map(([, script = '']) => scriptHashOf(script))
  return [
    "default-src 'none'",
    `script-src ${scriptHashes.length > 0 ? [...new Set(scriptHashes)].join(' ') : "'none'"}`,
    "style-src 'unsafe-inline'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ')
}

const isUnguardedPage = (response: Response) =>
  (response.headers.get('content-type') ?? '').startsWith('text/html') &&
  !response.headers.has('content-security-policy')

export const securedResponses = (appOrigin: string): MiddlewareHandler => {
  const isServedOverHttps = new URL(appOrigin).protocol === 'https:'
  return async (context, next) => {
    await next()
    if (context.res.status === 101) return
    const isPage = isUnguardedPage(context.res)
    if (!isPage && !isServedOverHttps) return
    const html = isPage ? await context.res.text() : undefined
    const secured = new Response(html ?? context.res.body, context.res)
    if (html !== undefined) secured.headers.set('content-security-policy', pagePolicyOf(html))
    if (isServedOverHttps) secured.headers.set('strict-transport-security', strictTransportSecurity)
    context.res = undefined
    context.res = secured
  }
}
