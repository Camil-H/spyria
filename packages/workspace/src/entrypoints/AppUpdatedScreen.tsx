import { buttonClass } from '@spyria/ui'
import { AuthScreen } from './AuthScreen.tsx'

export const AppUpdatedScreen = () => (
  <AuthScreen title="Spyria was updated and could not finish loading" description="Reload the page.">
    <button type="button" className={buttonClass} onClick={() => location.reload()}>
      Reload
    </button>
  </AuthScreen>
)
