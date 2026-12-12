export const minimumHostProtocol = 7
export const selfUpdateProtocol = 6

export const takesRuntimeWork = (host: { status: string; protocolVersion: number }) =>
  host.status === 'online' && host.protocolVersion >= minimumHostProtocol
