import { createHash, timingSafeEqual } from 'node:crypto'

const sha512Of = (text: string) => createHash('sha512').update(text).digest()

export const isSameSecret = (secret: string | undefined, given: unknown) =>
  secret !== undefined && typeof given === 'string' && timingSafeEqual(sha512Of(secret), sha512Of(given))
