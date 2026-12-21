import type { WorkspaceId } from '@spyria/kernel'
import { calloutClass, ErrorMessage, inlineActionClass, useGuardedAction } from '@spyria/ui'
import { deadlineLabelOf } from './format.ts'
import { useBillingCommands } from './providers.tsx'

export const PaymentFailedNotice = ({
  workspaceId,
  graceEndsAt,
}: {
  workspaceId: WorkspaceId
  graceEndsAt: string
}) => {
  const commands = useBillingCommands()
  const { errorMessage, isPending, run } = useGuardedAction()
  return (
    <div role="alert" className={calloutClass}>
      <p>
        The last payment for the Team plan failed. Update the card before {deadlineLabelOf(graceEndsAt)}, or the
        workspace moves to the free plan.{' '}
        <button
          type="button"
          className={inlineActionClass}
          disabled={isPending}
          onClick={() => run(async () => location.assign((await commands.openBillingPortal({ workspaceId })).url))}
        >
          Update the card
        </button>
      </p>
      <ErrorMessage message={errorMessage} />
    </div>
  )
}
