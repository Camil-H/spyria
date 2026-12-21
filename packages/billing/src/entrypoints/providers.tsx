import { createCommandsContext } from '@spyria/ui'
import type { BillingCommands } from './commands.ts'

export const [BillingCommandsProvider, useBillingCommands] =
  createCommandsContext<BillingCommands>('BillingCommandsProvider')
