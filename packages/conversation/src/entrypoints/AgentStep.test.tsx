import { expect, test } from 'bun:test'
import { messageId } from '@spyria/kernel'
import { prerender } from 'react-dom/static'
import type { AgentStep as Step } from '../domain/agent-steps.ts'
import { conversationMessageOf } from '../queries/testing.ts'
import { AgentStep } from './AgentStep.tsx'
import type { AgentStream, ConversationCommands } from './commands.ts'
import { ConversationProvider } from './providers.tsx'

const stepMessageOf = (step: Step) =>
  conversationMessageOf({
    id: messageId('message-step'),
    kind: 'step',
    authorName: 'Agent',
    body: 'tool',
    step,
    replyToId: messageId('message-prompt'),
    isRunning: true,
  })
const htmlOf = async (step: Step) => {
  const { prelude } = await prerender(
    <ConversationProvider commands={{} as ConversationCommands} agentStream={{} as AgentStream}>
      <AgentStep message={stepMessageOf(step)} />
    </ConversationProvider>,
  )
  return new Response(prelude).text()
}

test.each(['{}', ''])('a tool call whose input is %p shows only the tool it used', async (toolArguments) => {
  const html = await htmlOf({ type: 'tool', name: 'Task', arguments: toolArguments, result: null })
  expect(html).not.toContain('{}')
  expect(html).not.toContain('aria-expanded')
  expect(html).toContain('Used Task')
})

test('a tool call with an input shows it next to the tool it used', async () => {
  const html = await htmlOf({ type: 'tool', name: 'Task', arguments: '{"description":"Explore"}', result: null })
  expect(html).toContain('Used Task')
  expect(html).toContain('{&quot;description&quot;:&quot;Explore&quot;}')
  expect(html).toContain('aria-expanded')
})
