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

const descriptionOf = (isOnline: boolean, opensByItself: boolean) => {
  if (isOnline)
    return opensByItself
      ? 'It is probably restarting. This page opens Spyria by itself as soon as it is back.'
      : 'It is probably restarting. Try again in a moment.'
  return opensByItself
    ? 'Check your connection. This page opens Spyria by itself as soon as you are back online.'
    : 'Check your connection, then try again.'
}

export const ServerUnreachableScreen = ({ opensByItself }: { opensByItself: boolean }) => {
  const isOnline = useSyncExternalStore(subscribeToOnline, () => navigator.onLine)
  return (
    <AuthScreen
      title={isOnline ? 'Spyria is briefly unavailable' : 'You are offline'}
      description={descriptionOf(isOnline, opensByItself)}
    >
      <button type="button" className={buttonClass} onClick={() => location.reload()}>
        Try again
      </button>
    </AuthScreen>
  )
}
