import type { Clock } from '../cloud-https.ts'
import type { Fetcher } from '../operator-api.ts'
import { workspaceLinkKeyOf } from '../workspace-link.ts'
import type { InstanceWorkspace } from '../workspaces.ts'

export const operatorSettings = {
  origin: 'https://spyria.example.com',
  key: workspaceLinkKeyOf('integration-test-secret'),
}

export const fakeClock = (): Clock & { elapsed: () => number } => {
  let now = 0
  return {
    now: () => now,
    sleep: async (milliseconds) => {
      now += milliseconds
    },
    elapsed: () => now,
  }
}

export const serverListing = (workspace: InstanceWorkspace, answer: Response) => {
  const requests: string[] = []
  const fetcher: Fetcher = async (url, init) => {
    const { pathname } = new URL(url)
    requests.push(`${init.method} ${pathname}${init.body ? ` ${init.body}` : ''}`)
    if (pathname === '/operator/workspaces') return Response.json({ workspaces: [workspace] })
    return answer
  }
  return { requests, fetcher }
}

export const encoded = (text: string) => new TextEncoder().encode(text)
const sha256Of = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')

export const publishedOf = (assets: Record<string, Uint8Array>, checksummed = assets): Record<string, Uint8Array> => ({
  ...assets,
  'spyria-checksums.txt': encoded(
    Object.entries(checksummed)
      .map(([name, bytes]) => `${sha256Of(bytes)}  ${name}\n`)
      .join(''),
  ),
  'spyria-checksums.txt.sigstore.json': encoded('bundle'),
})
