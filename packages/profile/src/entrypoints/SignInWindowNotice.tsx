import { useState } from 'react'
import type { SignInWindowWatch } from '../domain/sign-in-window.ts'

export const useSignInWindowWatch = () => {
  const [isWindowOutOfSight, setIsWindowOutOfSight] = useState(false)
  const watching = async <Result,>(signIn: (watch: SignInWindowWatch) => Promise<Result>) => {
    setIsWindowOutOfSight(false)
    try {
      return await signIn({ onWindowOutOfSight: () => setIsWindowOutOfSight(true) })
    } finally {
      setIsWindowOutOfSight(false)
    }
  }
  return { isWindowOutOfSight, watching }
}

export const SignInWindowNotice = ({ isWindowOutOfSight }: { isWindowOutOfSight: boolean }) =>
  isWindowOutOfSight && (
    <p role="status" className="text-sm text-muted">
      Spyria can no longer see the sign-in window. If it is still open, finish signing in there; if you closed it, try
      again.
    </p>
  )
