export class DockerError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export const containerHardening = { CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'], ReadonlyRootfs: true }
export const hostMachineMapping = 'host.docker.internal:host-gateway'
const progressStreamPaths = ['/images/create']

export const pullFailureOf = (progress: string) =>
  progress
    .split('\n')
    .flatMap((line): { error?: string }[] => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })
    .find((event) => event.error)?.error

export type Mount = { Type: 'volume'; Source: string; Target: string; ReadOnly?: boolean }

export type Docker = <Result = unknown>(
  method: string,
  path: string,
  body?: unknown,
  timeoutMilliseconds?: number,
) => Promise<Result>

export const createDockerReader =
  (socketPath: string) =>
  async (path: string, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> => {
    const response = await fetch(`http://docker${path}`, { unix: socketPath, signal })
    if (!response.ok || !response.body)
      throw new DockerError(response.status, `Docker GET ${path.split('?')[0]} failed with ${response.status}`)
    return response.body
  }

export const createDocker =
  (socketPath: string, defaultTimeoutMilliseconds = 30_000): Docker =>
  async <Result>(method: string, path: string, body?: unknown, timeoutMilliseconds = defaultTimeoutMilliseconds) => {
    const response = await fetch(`http://docker${path}`, {
      method,
      unix: socketPath,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMilliseconds),
    })
    const text = await response.text()
    if (!response.ok && response.status !== 304)
      throw new DockerError(
        response.status,
        `Docker ${method} ${path.split('?')[0]} failed with ${response.status}: ${text.trim()}`,
      )
    const isJson =
      response.headers.get('content-type')?.includes('json') &&
      !progressStreamPaths.some((streamPath) => path.startsWith(streamPath))
    return (text && isJson ? JSON.parse(text) : text) as Result
  }
