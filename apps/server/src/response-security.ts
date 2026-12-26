import type { Context, MiddlewareHandler } from 'hono'

const strictTransportSecurity = 'max-age=31536000'
const nonceByRequest = new WeakMap<Request, string>()

export const pageNonceOf = (context: Context) => {
  const issued = nonceByRequest.get(context.req.raw)
  if (issued) return issued
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64')
  nonceByRequest.set(context.req.raw, nonce)
  return nonce
}

export const pagePolicyOf = (nonce: string | undefined) =>
  [
    "default-src 'none'",
    `script-src ${nonce ? `'nonce-${nonce}'` : "'none'"}`,
    "style-src 'unsafe-inline'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ')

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
    const secured = new Response(context.res.body, context.res)
    if (isPage) secured.headers.set('content-security-policy', pagePolicyOf(nonceByRequest.get(context.req.raw)))
    if (isServedOverHttps) secured.headers.set('strict-transport-security', strictTransportSecurity)
    context.res = undefined
    context.res = secured
  }
}
