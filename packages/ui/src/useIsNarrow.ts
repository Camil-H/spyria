import { useSyncExternalStore } from 'react'

export const narrowScreenQuery = '(width < 48rem)'

const narrowScreen = () => matchMedia(narrowScreenQuery)

const subscribe = (onChange: () => void) => {
  const query = narrowScreen()
  query.addEventListener('change', onChange)
  return () => query.removeEventListener('change', onChange)
}

export const useIsNarrow = () => useSyncExternalStore(subscribe, () => narrowScreen().matches)
