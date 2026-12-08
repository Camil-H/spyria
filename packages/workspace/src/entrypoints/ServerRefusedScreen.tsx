import { buttonClass } from '@spyria/ui'
import { AuthScreen } from './AuthScreen.tsx'

export const ServerRefusedScreen = ({ message }: { message: string }) => (
  <AuthScreen title="Spyria could not open" description={message}>
    <button type="button" className={buttonClass} onClick={() => location.reload()}>
      Try again
    </button>
  </AuthScreen>
)
