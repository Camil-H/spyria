import { useQuery } from '@spyria/db/react'
import type { MemberId, WorkspaceId } from '@spyria/kernel'
import { buttonClass, calloutClass, Dialog, ErrorMessage, fieldClass, labelClass, useGuardedAction } from '@spyria/ui'
import { type SubmitEvent, useState } from 'react'
import { Secret } from '../domain/secret.ts'
import { getAiProviders } from '../queries/get-ai-providers.ts'
import { getLlmCredentials } from '../queries/get-llm-credentials.ts'
import { useProfileCommands } from './providers.tsx'

const isFilledIn = (form: HTMLFormElement) =>
  [...new FormData(form).values()].every((value) => typeof value === 'string' && value.trim() !== '')

export const AddCredentialDialog = ({
  workspaceId,
  memberId,
  onClose,
}: {
  workspaceId: WorkspaceId
  memberId: MemberId
  onClose: () => void
}) => {
  const commands = useProfileCommands()
  const allowedProviders = useQuery(getAiProviders, workspaceId).providers.filter(({ isAllowed }) => isAllowed)
  const credentials = useQuery(getLlmCredentials, workspaceId, memberId)
  const { errorMessage, isPending, run } = useGuardedAction()
  const [isComplete, setIsComplete] = useState(false)
  const [providerId, setProviderId] = useState('')
  const providerName = allowedProviders.find(({ id }) => id === providerId)?.name
  const replaced = credentials.find(({ provider }) => provider === providerName)
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const isAdded = await run(() =>
      commands.addLlmCredential({
        workspaceId,
        provider: String(fields.get('provider')),
        secret: new Secret(String(fields.get('secret'))),
      }),
    )
    if (isAdded) onClose()
  }
  return (
    <Dialog label="Add LLM key" onClose={onClose}>
      <form
        onSubmit={submit}
        onChange={(event) => setIsComplete(isFilledIn(event.currentTarget))}
        className="flex flex-col gap-3"
      >
        <label className={labelClass}>
          Provider
          <select
            name="provider"
            value={providerId}
            onChange={(event) => setProviderId(event.target.value)}
            required
            className={fieldClass}
            data-initial-focus
          >
            <option value="">Choose a provider</option>
            {allowedProviders.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label className={labelClass}>
          Secret
          <input name="secret" type="password" autoComplete="off" className={fieldClass} />
        </label>
        {replaced && (
          <p className={calloutClass}>
            This replaces your {replaced.provider} key ••••{replaced.last4}: you can have one key per provider.
          </p>
        )}
        <ErrorMessage message={errorMessage} />
        <button type="submit" className={buttonClass} disabled={!isComplete || isPending}>
          {replaced ? 'Replace' : 'Add'}
        </button>
      </form>
    </Dialog>
  )
}
