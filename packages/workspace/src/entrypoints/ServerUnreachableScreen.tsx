import { buttonClass } from '@spyria/ui'
import { useSyncExternalStore } from 'react'
import { AuthScreen } from './AuthScreen.tsx'

const subscribeToOnline = (listener: () => void) => {
  window.addEventListener('online', listener)
  window.addEventListener('offline', listener)
  return () => {
    window.removeEventListener('online', listener)
    window.removeEventListener('offline', listener)
  }
}

export const ServerUnreachableScreen = () => {
  const isOnline = useSyncExternalStore(subscribeToOnline, () => navigator.onLine)
  return (
    <AuthScreen
      title={isOnline ? 'Spyria is briefly unavailable' : 'You are offline'}
      description={
        isOnline
          ? 'It is probably restarting. This page opens Spyria by itself as soon as it is back.'
          : 'Check your connection. This page opens Spyria by itself as soon as you are back online.'
      }
    >
      <button type="button" className={buttonClass} onClick={() => location.reload()}>
        Try again
      </button>
    </AuthScreen>
  )
}
