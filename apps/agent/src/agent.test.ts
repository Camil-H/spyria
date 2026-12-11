import { expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { lineReaderOf } from './acp.ts'
import { formShapes, startAgent } from './agent.ts'
import { maximumAttachmentBytes } from './attachments.ts'
import { refreshLockOf } from './refresh-lock.ts'
import { startTelemetry } from './telemetry.ts'
import { type AgentEvent, apiKey, clientOf, createAgentTestbed, kindOf, questionAt, textOf } from './testing.ts'

const { stateDirectory, stubCommand, launchOf, piLaunchOf, running, started } = createAgentTestbed()

const withTelemetryLines = async (run: (lines: Record<string, unknown>[]) => Promise<void>) => {
  const lines: Record<string, unknown>[] = []
  const telemetry = startTelemetry({ write: (line) => void lines.push(JSON.parse(line)) })
  try {
    await run(lines)
  } finally {
    await telemetry.shutdown()
  }
}

test('a session asks the harness to keep per-session details out of its system prompt, so the prompt prefix stays cacheable across chats', async () => {
  const { open, create, prompt } = started()
  const id = await create(launchOf())
  const socket = open(id)
  await prompt(id, 'stub:system-prompt')
  await socket.until(kindOf('turn_end'))
  expect(textOf(socket.events)).toContain('system-prompt:{"excludeDynamicSections":true}')
})

test('attachments saved in the runtime reach a harness inline when it declares it reads their kind, never a PDF, which it reads from its path, and a harness that declares none gets only the prompt text', async () => {
  const { open, create, attach, promptWith } = started()
  const id = await create(launchOf())
  const photo = await attach(id, 'a1', 'photo.png', 'png')
  const report = await attach(id, 'a2', 'report.pdf', 'pdf!')
  const song = await attach(id, 'a3', 'song.mp3', 'mp3')
  expect(photo).toBe(join(stateDirectory, 'attachments', 'a1', 'photo.png'))
  expect(readFileSync(report, 'utf8')).toBe('pdf!')
  const attachments = [
    { path: photo, mimeType: 'image/png' },
    { path: report, mimeType: 'application/pdf' },
    { path: song, mimeType: 'audio/mpeg' },
  ]
  const socket = open(id)
  await promptWith(id, 'What are these?', attachments)
  await socket.until(kindOf('turn_end'))
  expect(textOf(socket.events)).toStartWith('[t1] Saw image image/png 3 B. Hello')

  const textOnlyCommand = [stubCommand[0] ?? 'env', 'STUB_TEXT_ONLY=1', ...stubCommand.slice(1)]
  const textOnly = await create(launchOf({ acp_command: textOnlyCommand }))
  const textOnlySocket = open(textOnly)
  await promptWith(textOnly, 'What are these?', attachments)
  await textOnlySocket.until(kindOf('turn_end'))
  expect(textOf(textOnlySocket.events)).toStartWith('[t1] Hello')
})

test('a prompt streams chunks and ends its turn; Stop cancels the next turn and the session continues', async () => {
  const { call, open, create, prompt } = started()
  const id = await create(launchOf({ acp_model: 'stub-large' }))
  expect((await call('GET', `/api/conversations/${id}`)).body).toMatchObject({ id, execution_status: 'idle' })
  const socket = open(id)
  await prompt(id, 'hello')
  await socket.until(kindOf('turn_end'))
  expect(textOf(socket.events)).toBe('[t1] Hello from the stub (model stub-large, mode bypassPermissions).')
  expect(socket.events.find(kindOf('session_started'))?.update).toMatchObject({ resumeFailed: false })
  expect(socket.events.find(kindOf('turn_end'))).toMatchObject({ completed: true, update: { stopReason: 'end_turn' } })
  expect(socket.events.filter(kindOf('agent_message_chunk')).every((event) => !event.completed)).toBe(true)
  expect((await call('GET', `/api/conversations/${id}`)).body).toMatchObject({ execution_status: 'finished' })

  await prompt(id, 'stub:long')
  await socket.until((event) => event.update.status === 'in_progress')
  expect((await call('GET', `/api/conversations/${id}`)).body).toMatchObject({ execution_status: 'running' })
  expect((await call('POST', `/api/conversations/${id}/interrupt`, {})).status).toBe(200)
  await socket.until(kindOf('turn_end'), 2)
  expect(socket.events.filter(kindOf('turn_end')).at(-1)?.update.stopReason).toBe('cancelled')

  await call('POST', `/api/conversations/${id}/switch_acp_model`, { model: 'stub-default' })
  await prompt(id, 'again')
  await socket.until(kindOf('turn_end'), 3)
  expect(textOf(socket.events)).toEndWith('[t3] Hello from the stub (model stub-default, mode bypassPermissions).')
  expect(socket.events.filter(kindOf('config_option_update'))).toHaveLength(2)
  expect((await call('DELETE', `/api/conversations/${id}`)).status).toBe(200)
  expect((await call('GET', `/api/conversations/${id}`)).status).toBe(404)
})

const joinedBy = (call: ReturnType<typeof started>['call'], id: string) => ({
  send: (action: 'events' | 'joins', text: string, promptId: string) =>
    call('POST', `/api/conversations/${id}/${action}`, { content: [{ type: 'text', text }], prompt_id: promptId }),
})
const commandWith = (...variables: string[]) => [stubCommand[0] ?? 'env', ...variables, ...stubCommand.slice(1)]

test('a harness over ACP that advertises steering takes a joined message into its running turn at once, and the turn still ends as its first prompt', async () => {
  const { call, open, create } = started()
  const id = await create(launchOf())
  const socket = open(id)
  const { send } = joinedBy(call, id)
  await send('events', 'stub:pause', 'prompt-1')
  await socket.until((event) => textOf([event]) === 'Before the pause. ')
  expect((await send('joins', 'use tabs', 'joined-1')).status).toBe(200)
  await socket.until(kindOf('prompt_joined'))
  expect(socket.events.filter(kindOf('prompt_joined')).map(({ update }) => update)).toEqual([
    { sessionUpdate: 'prompt_joined', promptId: 'joined-1' },
  ])
  expect(socket.events.filter(kindOf('turn_end'))).toEqual([])
  expect((await send('joins', 'use tabs', 'joined-1')).status).toBe(200)
  await socket.until(kindOf('turn_end'))
  expect(socket.events.findLast(kindOf('turn_end'))?.update).toEqual({
    sessionUpdate: 'turn_end',
    stopReason: 'end_turn',
    promptId: 'prompt-1',
  })
  expect(textOf(socket.events)).toBe(
    '[t1] Before the pause. Took in: use tabs. Hello from the stub (model stub-default, mode bypassPermissions).',
  )
  expect(socket.events.filter(kindOf('prompt_joined'))).toHaveLength(1)
})

test('a harness over ACP that does not advertise steering refuses a joined message, so it waits for the turn to end', async () => {
  const { call, open, create } = started()
  const id = await create(launchOf({ acp_command: commandWith('STUB_NO_STEERING=1') }))
  const socket = open(id)
  const { send } = joinedBy(call, id)
  await send('events', 'stub:long', 'prompt-1')
  await socket.until((event) => event.update.status === 'in_progress')
  expect(await send('joins', 'and then this', 'joined-1')).toEqual({
    status: 409,
    body: { error: 'This agent takes messages only between turns' },
  })
  expect((await call('POST', `/api/conversations/${id}/interrupt`, {})).status).toBe(200)
  await socket.until(kindOf('turn_end'))
  expect(socket.events.filter(kindOf('prompt_joined'))).toEqual([])
})

test('with no turn running, a joined message is refused without reaching the harness, which would otherwise start a turn of its own', async () => {
  const { call, open, create } = started()
  const id = await create(launchOf({ acp_command: commandWith('STUB_FLAVOUR=codex') }))
  const socket = open(id)
  expect(await joinedBy(call, id).send('joins', 'too early', 'early-1')).toEqual({
    status: 409,
    body: { error: 'The agent has no turn running' },
  })
  await Bun.sleep(100)
  expect(socket.events.filter(kindOf('agent_message_chunk'))).toEqual([])
})

test.each([
  { flavour: 'claude-code', refusal: 'promptRequired', nextTurn: '[t2]' },
  { flavour: 'codex', refusal: 'startedNewTurn', nextTurn: '[t3]' },
])(
  'a message joined as the $flavour turn ends is refused ($refusal): any turn the harness started for it is cancelled, and it runs once as the next turn',
  async ({ flavour, refusal, nextTurn }) => {
    const { call, open, create } = started()
    const id = await create(launchOf({ acp_command: commandWith(`STUB_FLAVOUR=${flavour}`) }))
    const socket = open(id)
    const { send } = joinedBy(call, id)
    await send('events', 'stub:outro', 'prompt-1')
    await socket.until((event) => textOf([event]) === 'Wrapping up. ')
    expect(await send('joins', 'use tabs', 'joined-1')).toEqual({
      status: 409,
      body: { error: `The agent did not take the message: ${refusal}` },
    })
    await socket.until(kindOf('turn_end'))
    expect(socket.events.filter(kindOf('prompt_joined'))).toEqual([])
    await Bun.sleep(100)
    expect(textOf(socket.events)).not.toContain('[t2] Hello')

    expect((await send('events', 'use tabs', 'joined-1')).status).toBe(200)
    await socket.until(kindOf('turn_end'), 2)
    expect(socket.events.at(-1)?.update).toEqual({
      sessionUpdate: 'turn_end',
      stopReason: 'end_turn',
      promptId: 'joined-1',
    })
    expect(textOf(socket.events)).toEndWith(
      `${nextTurn} Hello from the stub (model ${flavour === 'codex' ? 'gpt-stub' : 'stub-default'}, mode bypassPermissions).`,
    )
    expect(textOf(socket.events).match(/Hello from the stub/g)).toHaveLength(2)
  },
)

test('a message the harness injects only after its turn was stopped is refused, so it runs as its own turn rather than being counted as joined', async () => {
  const { call, open, create } = started()
  const id = await create(launchOf({ acp_command: commandWith('STUB_STEER_DELAY_MS=300') }))
  const socket = open(id)
  const { send } = joinedBy(call, id)
  await send('events', 'stub:long', 'prompt-1')
  await socket.until((event) => event.update.status === 'in_progress')
  const joined = send('joins', 'use tabs', 'joined-1')
  await Bun.sleep(50)
  expect((await call('POST', `/api/conversations/${id}/interrupt`, { prompt_id: 'prompt-1' })).status).toBe(200)
  expect(await joined).toEqual({ status: 409, body: { error: 'The turn ended before the agent took the message' } })
  expect(socket.events.filter(kindOf('prompt_joined'))).toEqual([])

  expect((await send('events', 'use tabs', 'joined-1')).status).toBe(200)
  await socket.until(kindOf('turn_end'), 2)
  expect(socket.events.at(-1)?.update).toEqual({
    sessionUpdate: 'turn_end',
    stopReason: 'end_turn',
    promptId: 'joined-1',
  })
})

test('on Codex, a message joined while the turn still prepares its prompt waits until the prompt reached Codex, so it is taken into that turn rather than starting one that would get the prompt cancelled', async () => {
  const { call, open, create } = started()
  const id = await create(launchOf({ acp_command: commandWith('STUB_FLAVOUR=codex', 'STUB_STEER_DELAY_MS=300') }))
  const socket = open(id)
  const photo = join(stateDirectory, 'attachments', 'held-1', 'photo.png')
  mkdirSync(dirname(photo), { recursive: true })
  expect(Bun.spawnSync(['mkfifo', photo]).exitCode).toBe(0)
  expect(
    (
      await call('POST', `/api/conversations/${id}/events`, {
        content: [
          { type: 'text', text: 'stub:pause Look at this' },
          { type: 'attachment', path: photo, mimeType: 'image/png' },
        ],
        prompt_id: 'prompt-1',
      })
    ).status,
  ).toBe(200)
  const joinOnceTheTurnRuns = async () => {
    for (;;) {
      const joined = await joinedBy(call, id).send('joins', 'use tabs', 'joined-1')
      if (joined.body.error !== 'The agent has no turn running') return joined
    }
  }
  const joined = joinOnceTheTurnRuns()
  await Bun.sleep(100)
  await writeFile(photo, 'png')
  expect(await joined).toEqual({ status: 200, body: {} })

  await socket.until(kindOf('turn_end'))
  expect(socket.events.findLast(kindOf('turn_end'))?.update).toEqual({
    sessionUpdate: 'turn_end',
    stopReason: 'end_turn',
    promptId: 'prompt-1',
  })
  expect(textOf(socket.events)).toContain('Took in: use tabs. Hello from the stub')
  expect(textOf(socket.events).match(/Hello from the stub/g)).toHaveLength(1)
})

test('on Codex, the next prompt waits for a refused hand-off, so cancelling the turn Codex started for the message never cancels the prompt that follows', async () => {
  const { call, open, create } = started()
  const id = await create(launchOf({ acp_command: commandWith('STUB_FLAVOUR=codex', 'STUB_STEER_DELAY_MS=300') }))
  const socket = open(id)
  const { send } = joinedBy(call, id)
  await send('events', 'stub:outro', 'prompt-1')
  await socket.until((event) => textOf([event]) === 'Wrapping up. ')
  const joined = send('joins', 'use tabs', 'joined-1')
  await socket.until(kindOf('turn_end'))
  expect((await send('events', 'use tabs', 'joined-1')).status).toBe(200)
  expect(await joined).toEqual({ status: 409, body: { error: 'The agent did not take the message: startedNewTurn' } })

  await socket.until(kindOf('turn_end'), 2)
  expect(socket.events.at(-1)?.update).toEqual({
    sessionUpdate: 'turn_end',
    stopReason: 'end_turn',
    promptId: 'joined-1',
  })
  expect(textOf(socket.events)).toEndWith('[t3] Hello from the stub (model gpt-stub, mode bypassPermissions).')
  expect(textOf(socket.events).match(/Hello from the stub/g)).toHaveLength(2)
})

test('a conversation stays running while a later prompt runs after an earlier one was stopped, and finishes with the last', async () => {
  const { call, open, create, prompt } = started()
  const id = await create(launchOf())
  const socket = open(id)
  const statusOf = async () => (await call('GET', `/api/conversations/${id}`)).body.execution_status
  const isRunningCall = (event: AgentEvent) => event.update.status === 'in_progress'
  await prompt(id, 'stub:long')
  await socket.until(isRunningCall)
  await prompt(id, 'stub:long')
  expect((await call('POST', `/api/conversations/${id}/interrupt`, {})).status).toBe(200)
  const stoppedTurnEnd = (await socket.until(kindOf('turn_end'))).findIndex(kindOf('turn_end'))
  await socket.until((event) => socket.events.indexOf(event) > stoppedTurnEnd && isRunningCall(event))
  expect(await statusOf()).toBe('running')

  expect((await call('POST', `/api/conversations/${id}/interrupt`, {})).status).toBe(200)
  await socket.until(kindOf('turn_end'), 2)
  expect(await statusOf()).toBe('finished')
})

test('a prompt sent again with its id runs once: while it runs the repeat is ignored, once ended the repeat resends its turn end', async () => {
  const { call, open, create, promptWithId } = started()
  const id = await create(launchOf())
  const socket = open(id)
  expect((await promptWithId(id, 'stub:long', 'prompt-1')).status).toBe(200)
  await socket.until((event) => event.update.status === 'in_progress')
  expect((await promptWithId(id, 'stub:long', 'prompt-1')).status).toBe(200)
  await call('POST', `/api/conversations/${id}/interrupt`, {})
  await socket.until(kindOf('turn_end'))
  expect(socket.events.find(kindOf('turn_end'))?.update).toEqual({
    sessionUpdate: 'turn_end',
    stopReason: 'cancelled',
    promptId: 'prompt-1',
  })

  await promptWithId(id, 'hello', 'prompt-2')
  await socket.until(kindOf('turn_end'), 2)
  await promptWithId(id, 'hello', 'prompt-2')
  await socket.until(kindOf('turn_end'), 3)
  expect(textOf(socket.events)).toBe('[t1] [t2] Hello from the stub (model stub-default, mode bypassPermissions).')
  expect(socket.events.filter(kindOf('turn_end')).map(({ update }) => update.promptId)).toEqual([
    'prompt-1',
    'prompt-2',
    'prompt-2',
  ])
})

test('an interrupt naming a prompt that already ended cancels nothing, one naming the running prompt cancels it', async () => {
  const { call, open, create, promptWithId } = started()
  const id = await create(launchOf())
  const socket = open(id)
  const interrupt = (promptId: string) => call('POST', `/api/conversations/${id}/interrupt`, { prompt_id: promptId })
  await promptWithId(id, 'hello', 'prompt-ended')
  await socket.until(kindOf('turn_end'))
  await promptWithId(id, 'stub:long', 'prompt-running')
  await socket.until((event) => event.update.status === 'in_progress')

  expect((await interrupt('prompt-ended')).status).toBe(200)
  await Bun.sleep(100)
  expect(socket.events.filter(kindOf('turn_end'))).toHaveLength(1)
  expect((await call('GET', `/api/conversations/${id}`)).body).toMatchObject({ execution_status: 'running' })

  expect((await interrupt('prompt-running')).status).toBe(200)
  await socket.until(kindOf('turn_end'), 2)
  expect(socket.events.filter(kindOf('turn_end')).at(-1)?.update).toMatchObject({
    stopReason: 'cancelled',
    promptId: 'prompt-running',
  })
})

test('an interrupt naming a prompt queued behind the running one ends only that prompt, and the running prompt goes on', async () => {
  const { call, open, create, promptWithId } = started()
  const id = await create(launchOf())
  const socket = open(id)
  const interrupt = (promptId: string) => call('POST', `/api/conversations/${id}/interrupt`, { prompt_id: promptId })
  await promptWithId(id, 'stub:long', 'prompt-running')
  await socket.until((event) => event.update.status === 'in_progress')
  await promptWithId(id, 'hello', 'prompt-queued')

  expect((await interrupt('prompt-queued')).status).toBe(200)
  await socket.until(kindOf('turn_end'))
  await Bun.sleep(100)
  expect(socket.events.filter(kindOf('turn_end')).map(({ update }) => update)).toEqual([
    { sessionUpdate: 'turn_end', stopReason: 'cancelled', promptId: 'prompt-queued' },
  ])
  expect((await call('GET', `/api/conversations/${id}`)).body).toMatchObject({ execution_status: 'running' })

  expect((await interrupt('prompt-running')).status).toBe(200)
  await socket.until(kindOf('turn_end'), 2)
  expect(socket.events.filter(kindOf('turn_end')).at(-1)?.update).toMatchObject({
    stopReason: 'cancelled',
    promptId: 'prompt-running',
  })
  await promptWithId(id, 'hello', 'prompt-after')
  await socket.until(kindOf('turn_end'), 3)
  expect(socket.events.filter(kindOf('turn_end')).at(-1)?.update).toEqual({
    sessionUpdate: 'turn_end',
    stopReason: 'end_turn',
    promptId: 'prompt-after',
  })
})

test('stopping a prompt queued behind one waiting on a question leaves that question open, and its answer still reaches the adapter', async () => {
  const { call, open, create, promptWithId } = started()
  const id = await create(launchOf())
  const socket = open(id)
  await promptWithId(id, 'stub:ask', 'prompt-asking')
  const questionId = await questionAt(socket, 1)
  await promptWithId(id, 'hello', 'prompt-queued')

  expect((await call('POST', `/api/conversations/${id}/interrupt`, { prompt_id: 'prompt-queued' })).status).toBe(200)
  await socket.until(kindOf('turn_end'))
  expect(socket.events.filter(kindOf('question_closed'))).toEqual([])
  const answered = await call('POST', `/api/conversations/${id}/questions/${questionId}`, {
    answers: { question_0: 'SQLite' },
  })
  expect(answered.status).toBe(200)
  await socket.until(kindOf('turn_end'), 2)
  expect(answerOf(socket.events)).toEqual({ action: 'accept', content: { question_0: 'SQLite' } })
  expect(socket.events.filter(kindOf('turn_end')).map(({ update }) => [update.promptId, update.stopReason])).toEqual([
    ['prompt-queued', 'cancelled'],
    ['prompt-asking', 'end_turn'],
  ])
})

test('an interrupt naming a prompt never received ends its turn as cancelled at once, and a late delivery of it only repeats that turn end', async () => {
  const { call, open, create, promptWithId } = started()
  const id = await create(launchOf())
  const socket = open(id)
  const cancelledTurnEnd = { sessionUpdate: 'turn_end', stopReason: 'cancelled', promptId: 'prompt-unsent' }

  expect((await call('POST', `/api/conversations/${id}/interrupt`, { prompt_id: 'prompt-unsent' })).status).toBe(200)
  await socket.until(kindOf('turn_end'))
  expect(socket.events.find(kindOf('turn_end'))?.update).toEqual(cancelledTurnEnd)

  expect((await promptWithId(id, 'hello', 'prompt-unsent')).status).toBe(200)
  await socket.until(kindOf('turn_end'), 2)
  await promptWithId(id, 'hello', 'prompt-next')
  await socket.until(kindOf('turn_end'), 3)
  expect(socket.events.filter(kindOf('turn_end')).map(({ update }) => update)).toEqual([
    cancelledTurnEnd,
    cancelledTurnEnd,
    { sessionUpdate: 'turn_end', stopReason: 'end_turn', promptId: 'prompt-next' },
  ])
  expect(textOf(socket.events)).toBe('[t1] Hello from the stub (model stub-default, mode bypassPermissions).')
})

test('a conversation remembers the last prompt ids, as many as it is set to keep: an older one sent again runs again', async () => {
  const { open, create, promptWithId } = started({ rememberedPromptCount: 3 })
  const id = await create(launchOf())
  const socket = open(id)
  for (let index = 0; index <= 3; index++) {
    await promptWithId(id, 'hello', `prompt-${index}`)
    await socket.until(kindOf('turn_end'), index + 1)
  }
  await promptWithId(id, 'hello', 'prompt-1')
  await socket.until(kindOf('turn_end'), 5)
  await promptWithId(id, 'hello', 'prompt-0')
  await socket.until(kindOf('turn_end'), 6)
  expect(
    socket.events
      .filter(kindOf('turn_end'))
      .slice(-2)
      .map(({ update }) => update.promptId),
  ).toEqual(['prompt-1', 'prompt-0'])
  expect(textOf(socket.events)).toEndWith('[t5] Hello from the stub (model stub-default, mode bypassPermissions).')
})

test('events are numbered per conversation, resent after a sequence number, from a bounded buffer that says how many it no longer holds', async () => {
  const { open, create, prompt } = started({ bufferSize: 4 })
  const id = await create(launchOf())
  const live = open(id)
  await prompt(id, 'stub:think')
  const events = await live.until(kindOf('turn_end'))
  expect(events.map(({ seq }) => seq)).toEqual(events.map((_, index) => index + 1))
  expect(events.map(({ id: eventId }) => eventId)).toEqual(events.map(({ seq }) => `${id}:${seq}`))
  expect(events.filter(kindOf('agent_thought_chunk')).map(({ completed }) => completed)).toEqual([false, false])

  const lastSeq = events.length
  const workspaceSeq = Number(events.find(kindOf('workspace'))?.seq)
  const resent = open(id, lastSeq - 2)
  await resent.until(kindOf('turn_end'))
  expect(resent.events.map(({ seq }) => seq)).toEqual([workspaceSeq, lastSeq - 1, lastSeq])
  const everything = open(id)
  await everything.until(kindOf('turn_end'))
  expect(everything.events.map(({ seq }) => seq)).toEqual([lastSeq - 4, lastSeq - 3, lastSeq - 2, lastSeq - 1, lastSeq])
  expect(everything.events[0]).toMatchObject({
    id: `${id}:${lastSeq - 4}`,
    completed: true,
    update: { sessionUpdate: 'events_lost', count: lastSeq - 4 },
  })
  const resentAfterLoss = open(id, 2)
  await resentAfterLoss.until(kindOf('turn_end'))
  expect(resentAfterLoss.events.find(kindOf('events_lost'))?.update).toEqual({
    sessionUpdate: 'events_lost',
    count: lastSeq - 6,
  })

  const intruder = open(id, 0, 'wrong-key')
  expect(await intruder.closed).toBe(1008)
  expect(intruder.events).toEqual([])
})

test('the replay buffer is also capped by bytes: it keeps the newest events that fit, and at least the last one', async () => {
  const { open, create, prompt } = started({ bufferBytes: 1500 })
  const id = await create(launchOf())
  const live = open(id)
  await prompt(id, 'stub:think')
  const events = await live.until(kindOf('turn_end'))
  const bytesOf = (event: AgentEvent) => Buffer.byteLength(JSON.stringify(event))
  const kept = events.filter((_, index) => events.slice(index).reduce((sum, event) => sum + bytesOf(event), 0) <= 1500)
  expect(kept.length).toBeGreaterThan(0)
  expect(kept.length).toBeLessThan(events.length)
  const replayed = open(id)
  await replayed.until(kindOf('turn_end'))
  const [lost, ...resent] = replayed.events.filter((event) => !kindOf('workspace')(event))
  expect(lost?.update).toEqual({ sessionUpdate: 'events_lost', count: events.length - kept.length })
  expect(resent).toEqual(kept.filter((event) => !kindOf('workspace')(event)))

  const tiny = started({ bufferBytes: 1 })
  const tinyId = await tiny.create(launchOf())
  const tinyLive = tiny.open(tinyId)
  await tiny.prompt(tinyId, 'hello')
  const tinyEvents = await tinyLive.until(kindOf('turn_end'))
  const tinyReplay = tiny.open(tinyId)
  await tinyReplay.until(kindOf('turn_end'))
  expect(tinyReplay.events.filter((event) => !kindOf('workspace')(event) && !kindOf('events_lost')(event))).toEqual(
    tinyEvents.slice(-1),
  )
})

test('adapter lines are cut at every newline across chunks: carriage returns and empty lines kept, a last line without newline waits', () => {
  const lines: string[] = []
  const read = lineReaderOf((line) => lines.push(line))
  for (const chunk of ['{"a":1}\r\n{"b"', ':2}', '\n\n', '{"c":', '3}\n{"d":4}']) read(chunk)
  expect(lines).toEqual(['{"a":1}\r', '{"b":2}', '', '{"c":3}'])
  read('\n')
  expect(lines.at(-1)).toBe('{"d":4}')
  const longLine = JSON.stringify({ text: 'x'.repeat(20 * 1024 * 1024) })
  const startedAt = performance.now()
  for (let start = 0; start < longLine.length; start += 64 * 1024) read(longLine.slice(start, start + 64 * 1024))
  read('\n')
  expect(performance.now() - startedAt).toBeLessThan(150)
  expect(lines.at(-1)).toBe(longLine)
})

test('the final tool call update carries the merged call; turn ends and adapter errors are events', async () => {
  const { call, open, create, prompt } = started()
  const id = await create(launchOf())
  const socket = open(id)
  await prompt(id, 'stub:tools')
  await socket.until(kindOf('turn_end'))
  const finals = socket.events.filter((event) => kindOf('tool_call_update')(event) && event.completed)
  expect(finals.map(({ update }) => update)).toEqual([
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'edit-1',
      title: 'Edit app.ts',
      kind: 'edit',
      status: 'completed',
      rawInput: { file_path: '/workspace/project/app.ts', old_string: 'one', new_string: 'two' },
      locations: [{ path: '/workspace/project/app.ts' }],
      content: [{ type: 'diff', path: '/workspace/project/app.ts', oldText: 'one', newText: 'two' }],
    },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'command-1',
      title: 'npm test',
      kind: 'execute',
      status: 'failed',
      rawInput: { command: 'npm test' },
      rawOutput: 'exit code 1',
      content: [{ type: 'content', content: { type: 'text', text: 'Tests failed' } }],
    },
  ])
  expect(socket.events.filter(kindOf('tool_call')).every((event) => !event.completed)).toBe(true)
  expect(socket.events.filter(kindOf('tool_call')).map(({ update }) => update.title)).toEqual([
    'Edit app.ts',
    'npm test',
  ])
  expect(textOf(socket.events)).toContain('permission:allow-always')

  await prompt(id, 'stub:fail')
  await socket.until(kindOf('turn_end'), 2)
  expect(socket.events.slice(-2).map(({ update, completed }) => ({ update, completed }))).toEqual([
    { update: { sessionUpdate: 'error', message: 'Authentication required', code: -32000 }, completed: true },
    { update: { sessionUpdate: 'turn_end', stopReason: 'error' }, completed: true },
  ])

  await prompt(id, 'stub:crash')
  await socket.until(kindOf('turn_end'), 3)
  expect(socket.events.slice(-2).map(({ update }) => update)).toEqual([
    { sessionUpdate: 'error', message: 'The adapter exited with code 3' },
    { sessionUpdate: 'turn_end', stopReason: 'error' },
  ])
  expect((await call('GET', `/api/conversations/${id}`)).body).toMatchObject({ execution_status: 'error' })
  expect((await prompt(id, 'after the crash')).status).toBe(409)

  await withTelemetryLines(async (lines) => {
    const failing = await call('POST', '/api/conversations', {
      ...launchOf(),
      agent: { acp_command: ['env', 'STUB_FAIL_START=1', ...stubCommand.slice(1)] },
    })
    expect(failing.body).toMatchObject({ execution_status: 'error', error: 'Authentication required' })
    const adapterFailures = () => lines.filter((line) => line['event.name'] === 'agent.adapter_failed')
    for (const deadline = Date.now() + 5_000; adapterFailures().length === 0 && Date.now() < deadline; )
      await Bun.sleep(10)
    expect(adapterFailures()).toHaveLength(1)
  })

  const missing = await create({ ...launchOf(), agent: { acp_command: ['spyria-agent-no-such-adapter'] } })
  expect((await call('GET', `/api/conversations/${missing}`)).body).toMatchObject({ execution_status: 'error' })
  const failedStart = open(missing)
  await failedStart.until(kindOf('error'))
  expect(failedStart.events.map(({ update }) => update.sessionUpdate)).toEqual(['error'])
})

test("a command's terminal output streams as its output so far and ends in the final update with its exit code", async () => {
  const { open, create, prompt } = started()
  const id = await create(launchOf())
  const socket = open(id)
  await prompt(id, 'stub:terminal')
  await socket.until(kindOf('turn_end'))
  const updates = socket.events.filter(kindOf('tool_call_update'))
  expect(updates.map(({ update, completed }) => ({ rawOutput: update.rawOutput, completed }))).toEqual([
    { rawOutput: { formatted_output: 'one\n' }, completed: false },
    { rawOutput: { formatted_output: 'one\ntwo\n' }, completed: false },
    { rawOutput: { exit_code: 2, formatted_output: 'one\ntwo\nfailed' }, completed: true },
  ])
})

test('a call without input shows once it runs, and one still waiting for its input shows before its turn ends', async () => {
  const { call, open, create, prompt } = started()
  const id = await create(launchOf())
  const socket = open(id)
  const reportsOf = (toolCallId: string) =>
    socket.events
      .filter((event) => event.update.toolCallId === toolCallId || kindOf('turn_end')(event))
      .map(({ update }) => [update.sessionUpdate, update.status])
  await prompt(id, 'stub:no-input')
  await socket.until(kindOf('turn_end'))
  expect(reportsOf('no-input-1')).toEqual([
    ['tool_call', 'in_progress'],
    ['tool_call_update', 'in_progress'],
    ['tool_call_update', 'completed'],
    ['turn_end', undefined],
  ])

  await prompt(id, 'stub:stalled')
  await socket.until((event) => textOf([event]) === 'waiting ', 2)
  expect(socket.events.filter((event) => event.update.toolCallId === 'stalled-2')).toEqual([])
  expect((await call('POST', `/api/conversations/${id}/interrupt`, {})).status).toBe(200)
  await socket.until(kindOf('turn_end'), 2)
  expect(reportsOf('stalled-2').slice(-2)).toEqual([
    ['tool_call', 'pending'],
    ['turn_end', undefined],
  ])
})

test('a create with a known id returns that conversation without a second adapter, a new id starts its own, a malformed id is refused', async () => {
  const { call, open, prompt } = started()
  const launches = join(stateDirectory, `launches-${crypto.randomUUID()}`)
  const launch = launchOf({
    acp_command: ['sh', '-c', `echo launched >> ${launches}; exec "$@"`, 'sh', ...stubCommand],
  })
  const launchCount = async () => (await Bun.file(launches).text()).trim().split('\n').length
  const id = crypto.randomUUID()
  const [first, retried] = await Promise.all([
    call('POST', '/api/conversations', { ...launch, id }),
    Bun.sleep(5).then(() => call('POST', '/api/conversations', { ...launch, id })),
  ])
  expect(first).toMatchObject({ status: 201, body: { id, execution_status: 'idle' } })
  expect(retried).toMatchObject({ status: 200, body: { id, execution_status: 'idle' } })
  expect((await call('POST', '/api/conversations', { ...launch, id })).body).toEqual(first.body)
  expect(await launchCount()).toBe(1)
  const socket = open(id)
  await prompt(id, 'hello')
  await socket.until(kindOf('turn_end'))
  expect(socket.events.filter(kindOf('session_started'))).toHaveLength(1)

  const other = await call('POST', '/api/conversations', { ...launch, id: crypto.randomUUID() })
  expect(other.status).toBe(201)
  expect(other.body.id).not.toBe(id)
  expect(await launchCount()).toBe(2)
  expect((await call('POST', '/api/conversations', { ...launch, id: '../x' })).status).toBe(400)
})

test('the workspace is reported at session start and after a turn only when it changed: no branch without git, then the branch; resent on reconnect', async () => {
  const { open, create, prompt } = started()
  const workingDirectory = mkdtempSync(join(tmpdir(), 'spyria-agent-workspace-'))
  const id = await create({ ...launchOf(), workspace: { working_dir: workingDirectory } })
  const socket = open(id)
  const turns = [
    { text: 'hello', workspaces: 1 },
    { text: 'stub:branch feature/plan', workspaces: 2 },
    { text: 'again', workspaces: 2 },
    { text: 'stub:branch fix/totals', workspaces: 3 },
  ]
  for (const [index, { text, workspaces }] of turns.entries()) {
    await prompt(id, text)
    await socket.until(kindOf('turn_end'), index + 1)
    await socket.until(kindOf('workspace'), workspaces)
  }
  const workspaceOf = (branch?: string) => ({
    sessionUpdate: 'workspace',
    cwd: workingDirectory,
    ...(branch && { branch }),
  })
  expect(
    socket.events
      .filter((event) => kindOf('workspace')(event) || kindOf('turn_end')(event))
      .map(({ update, completed }) => (update.sessionUpdate === 'turn_end' ? 'turn_end' : { update, completed })),
  ).toEqual([
    { update: workspaceOf(), completed: false },
    'turn_end',
    'turn_end',
    { update: workspaceOf('feature/plan'), completed: false },
    'turn_end',
    'turn_end',
    { update: workspaceOf('fix/totals'), completed: false },
  ])
  const reopened = open(id, socket.events.at(-1)?.seq)
  await reopened.until(kindOf('workspace'))
  expect(reopened.events.map(({ update }) => update)).toEqual([workspaceOf('fix/totals')])
  rmSync(workingDirectory, { recursive: true, force: true })
})

test('a subscription launch gets no gateway URL and no key, spyria-agent never logs environment values, and its own children never see its session key', async () => {
  const secretValues = ['inherited-anthropic-key-0001', 'http://gateway.invalid/v1', 'sk-spyria-llm-token-0002', apiKey]
  const fakeGitDirectory = mkdtempSync(join(tmpdir(), 'spyria-agent-git-'))
  const gitEnvironmentPath = join(fakeGitDirectory, 'environment')
  writeFileSync(
    join(fakeGitDirectory, 'git'),
    `#!/bin/sh\nenv > ${gitEnvironmentPath}.$$ && mv ${gitEnvironmentPath}.$$ ${gitEnvironmentPath}\nexit 1\n`,
    { mode: 0o755 },
  )
  const child = Bun.spawn(['bun', new URL('./main.ts', import.meta.url).pathname], {
    env: {
      PATH: `${fakeGitDirectory}:${process.env.PATH}`,
      HOME: String(process.env.HOME),
      PORT: '0',
      OH_SESSION_API_KEYS_0: apiKey,
      ANTHROPIC_API_KEY: 'inherited-anthropic-key-0001',
      ANTHROPIC_BASE_URL: 'http://gateway.invalid/v1',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const reader = child.stdout.getReader()
  let output = ''
  while (!/"server.port":(\d+)/.test(output)) {
    const { value, done } = await reader.read()
    if (done) throw new Error(`spyria-agent did not start: ${output}`)
    output += new TextDecoder().decode(value)
  }
  const { open, create, prompt } = clientOf(Number(/"server.port":(\d+)/.exec(output)?.[1]))
  try {
    const envOf = async (launch: object) => {
      const id = await create(launch)
      const socket = open(id)
      await prompt(id, 'stub:env')
      await socket.until(kindOf('turn_end'))
      return JSON.parse(/env:(\[.*?\])/.exec(textOf(socket.events))?.[1] ?? '[]') as string[]
    }
    const subscriptionCommand = ['env', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1', ...stubCommand]
    const subscription = await envOf(launchOf({ acp_command: subscriptionCommand }))
    expect(subscription).toContain('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC')
    expect(subscription.filter((name) => /ANTHROPIC|OPENAI|BASE_URL|SESSION_API|KEY|TOKEN/.test(name))).toEqual([])
    const apiKeyLaunch = await envOf(
      launchOf(
        { acp_command: ['env', 'ANTHROPIC_BASE_URL=http://gateway.invalid', ...stubCommand] },
        { ANTHROPIC_API_KEY: { kind: 'StaticSecret', value: 'sk-spyria-llm-token-0002' } },
      ),
    )
    expect(apiKeyLaunch).toEqual(expect.arrayContaining(['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL']))
    await create({
      ...launchOf({ acp_command: ['spyria-agent-no-such-adapter'] }),
      secrets: { X: { value: 'sk-spyria-llm-token-0002' } },
    })
  } finally {
    child.kill()
  }
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read())
    output += new TextDecoder().decode(chunk.value)
  const logs = output + (await new Response(child.stderr).text())
  expect(logs).toContain('"event.name":"agent.listening"')
  for (const value of secretValues) expect(logs).not.toContain(value)
  const gitEnvironment = readFileSync(gitEnvironmentPath, 'utf8')
  rmSync(fakeGitDirectory, { recursive: true, force: true })
  expect(gitEnvironment).toContain('PATH=')
  expect(gitEnvironment).not.toContain('OH_SESSION_API_KEYS_0')
  expect(gitEnvironment).not.toContain(apiKey)
})

test('a new spyria-agent resumes the session of an earlier one, and a missing session falls back to a new one', async () => {
  const first = started()
  const id = await first.create(launchOf())
  const socket = first.open(id)
  await first.prompt(id, 'hello')
  await socket.until(kindOf('turn_end'))
  const sessionId = String(socket.events.find(kindOf('session_started'))?.update.sessionId)
  first.agent.stop()

  const second = started()
  const resumedId = await second.create(launchOf({ acp_resume_session_id: sessionId }))
  expect((await second.call('GET', `/api/conversations/${resumedId}`)).body).toMatchObject({
    acp_session_id: sessionId,
  })
  const resumed = second.open(resumedId)
  await second.prompt(resumedId, 'hello again')
  await resumed.until(kindOf('turn_end'))
  expect(resumed.events.find(kindOf('session_started'))?.update).toMatchObject({ sessionId, resumeFailed: false })
  expect(textOf(resumed.events)).toStartWith('[t2]')

  const fallbackId = await second.create(launchOf({ acp_resume_session_id: crypto.randomUUID() }))
  const fallback = second.open(fallbackId)
  const [start] = await fallback.until(kindOf('session_started'))
  expect(start?.update).toMatchObject({ resumeFailed: true })
  expect(start?.update.sessionId).not.toBe(sessionId)
})

test("an ACP harness whose Claude process dies mid-turn is restarted: the turn ends with a notice, the next prompt keeps the session, and the adapter's error output is logged redacted", async () => {
  await withTelemetryLines(async (lines) => {
    const { call, open, create, prompt } = started()
    const id = await create(
      launchOf({ acp_model: 'stub-large' }, { CLAUDE_CODE_OAUTH_TOKEN: { value: 'subscription-token-0003' } }),
    )
    const socket = open(id)
    await prompt(id, 'hello')
    await socket.until(kindOf('turn_end'))
    await prompt(id, 'stub:die')
    await socket.until(kindOf('turn_end'), 2)
    expect(socket.events.filter(kindOf('error')).map(({ update }) => update.message)).toEqual([
      'The agent restarted; send your message again. It reported: Claude Code process exited with code 1',
    ])
    expect(socket.events.filter(kindOf('turn_end')).at(-1)?.update.stopReason).toBe('error')
    const [first, reloaded] = socket.events.filter(kindOf('session_started'))
    expect(reloaded?.update).toMatchObject({ sessionId: first?.update.sessionId, resumeFailed: false })
    expect(textOf(socket.events)).not.toContain('REPLAYED')
    expect((await call('GET', `/api/conversations/${id}`)).body).toMatchObject({ execution_status: 'finished' })

    await prompt(id, 'hello again')
    await socket.until(kindOf('turn_end'), 3)
    expect(textOf(socket.events)).toEndWith('[t3] Hello from the stub (model stub-large, mode bypassPermissions).')

    const failure = lines.find((line) => line['event.name'] === 'agent.adapter_failed')
    expect(failure?.['conversation.id']).toBe(id)
    expect(String(failure?.['adapter.error_output']).split('\n')).toEqual([
      'Claude Code started with [redacted]',
      'retrying with [redacted]',
      'Claude Code process exited with code 1',
    ])
    expect(JSON.stringify(lines)).not.toContain('subscription-token-0003')
    expect(JSON.stringify(lines)).not.toContain('sk-ant-oat01-stubtoken')
    expect(JSON.stringify(socket.events)).not.toContain('subscription-token-0003')
  })
})

test('a restart notice leaves out a command the agent asked to run, which a member cannot, and asks to restart the session instead', async () => {
  const { open, create, prompt } = started()
  const id = await create(launchOf())
  const socket = open(id)
  await prompt(id, 'stub:die-asking-command')
  await socket.until(kindOf('turn_end'))
  expect(socket.events.filter(kindOf('error')).map(({ update }) => update.message)).toEqual([
    'The agent restarted; send your message again. If it happens again, restart the session',
  ])
})

test('a session found dead before any output is restarted and the prompt is sent once more', async () => {
  const { open, create, prompt } = started()
  const id = await create(launchOf())
  const socket = open(id)
  await prompt(id, 'stub:die-early')
  await socket.until(kindOf('turn_end'))
  expect(socket.events.filter(kindOf('error'))).toEqual([])
  expect(socket.events.find(kindOf('turn_end'))?.update.stopReason).toBe('end_turn')
  expect(textOf(socket.events)).toBe('[t2] Hello from the stub (model stub-default, mode bypassPermissions).')
  expect(socket.events.filter(kindOf('session_started'))).toHaveLength(2)
})

test('a Claude Code login refresh lock abandoned by a holder that died mid-refresh is removed before the harness starts and before it restarts, so its next refresh is not refused', async () => {
  const homeDirectory = mkdtempSync(join(tmpdir(), 'spyria-agent-home-'))
  const lock = refreshLockOf(homeDirectory)
  const abandon = () => {
    mkdirSync(lock, { recursive: true })
    writeFileSync(`${lock}.owner`, '{"pid":111}')
    const twoMinutesAgo = (Date.now() - 120_000) / 1000
    utimesSync(lock, twoMinutesAgo, twoMinutesAgo)
  }
  try {
    abandon()
    const { call, create } = started({ homeDirectory })
    const id = await create(launchOf())
    expect(existsSync(lock)).toBe(false)
    expect(existsSync(`${lock}.owner`)).toBe(false)

    abandon()
    expect((await call('POST', `/api/conversations/${id}/restart`, {})).body).toMatchObject({
      execution_status: 'idle',
    })
    expect(existsSync(lock)).toBe(false)
    expect(existsSync(`${lock}.owner`)).toBe(false)
  } finally {
    rmSync(homeDirectory, { recursive: true, force: true })
  }
})

test('a login folder the agent cannot read leaves the refresh lock in place but still lets the harness start and restart', async () => {
  const homeDirectory = mkdtempSync(join(tmpdir(), 'spyria-agent-home-'))
  const loginDirectory = dirname(refreshLockOf(homeDirectory))
  mkdirSync(loginDirectory)
  chmodSync(loginDirectory, 0o000)
  try {
    const { call, create } = started({ homeDirectory })
    const id = await create(launchOf())
    expect((await call('GET', `/api/conversations/${id}`)).body).toMatchObject({ execution_status: 'idle' })
    expect((await call('POST', `/api/conversations/${id}/restart`, {})).body).toMatchObject({
      execution_status: 'idle',
    })
  } finally {
    chmodSync(loginDirectory, 0o700)
    rmSync(homeDirectory, { recursive: true, force: true })
  }
})

test('restart ends a running turn and reloads the session; it also brings back a conversation whose adapter exited', async () => {
  const { call, open, create, prompt } = started()
  const id = await create(launchOf())
  const socket = open(id)
  await prompt(id, 'stub:long')
  await socket.until((event) => event.update.status === 'in_progress')
  const restarted = await call('POST', `/api/conversations/${id}/restart`, {})
  expect(restarted).toMatchObject({ status: 200, body: { id, execution_status: 'idle' } })
  await socket.until(kindOf('turn_end'))
  expect(socket.events.find(kindOf('turn_end'))?.update.stopReason).toBe('cancelled')

  await prompt(id, 'stub:crash')
  await socket.until(kindOf('turn_end'), 2)
  expect((await call('GET', `/api/conversations/${id}`)).body).toMatchObject({ execution_status: 'error' })
  expect((await call('POST', `/api/conversations/${id}/restart`, {})).body).toMatchObject({ execution_status: 'idle' })
  await prompt(id, 'hello')
  await socket.until(kindOf('turn_end'), 3)
  expect(textOf(socket.events)).toEndWith('[t3] Hello from the stub (model stub-default, mode bypassPermissions).')
  const sessionIds = socket.events.filter(kindOf('session_started')).map(({ update }) => update.sessionId)
  expect(new Set(sessionIds).size).toBe(1)
  expect(sessionIds).toHaveLength(3)
})

const isAlive = (pid: number) => {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}

test.each([
  ['an ACP adapter', 'session/new', () => launchOf()],
  ['Pi', 'get_state', () => piLaunchOf()],
])(
  '%s that never answers %s is stopped after the request timeout and its conversation fails with what it last reported',
  async (_, method, launch) => {
    await withTelemetryLines(async (lines) => {
      const { call } = started({ requestTimeoutMilliseconds: 400 })
      const silentLaunch = launch()
      silentLaunch.agent.acp_command = ['env', `STUB_SILENT=${method}`, ...(silentLaunch.agent.acp_command as string[])]
      const { status, body } = await call('POST', '/api/conversations', silentLaunch)
      expect(status).toBe(201)
      expect(body).toMatchObject({
        execution_status: 'error',
        error: `The agent did not respond within 0.4 seconds. It reported: Waiting on ${method}`,
      })
      const pid = Number(readFileSync(join(stateDirectory, 'silent.pid'), 'utf8'))
      for (const deadline = Date.now() + 5_000; isAlive(pid) && Date.now() < deadline; ) await Bun.sleep(10)
      expect(isAlive(pid)).toBe(false)
      await Bun.sleep(200)
      const failures = lines.filter((line) => line['event.name'] === 'agent.adapter_failed')
      expect(failures.map((failure) => failure['adapter.unanswered_method'])).toStrictEqual(['session/new'])
    })
  },
)

const silentOn = (method: string, launch: ReturnType<typeof launchOf>, ...extra: string[]) => {
  launch.agent.acp_command = ['env', `STUB_SILENT=${method}`, ...extra, ...(launch.agent.acp_command as string[])]
  return launch
}

test.each([
  ['an ACP adapter', 'session/set_config_option', 'stub-large', () => launchOf()],
  ['Pi', 'set_model', 'stub/stub-large', () => piLaunchOf()],
])(
  'with %s, a model switch it never answers during a turn ends that turn with the timeout as its only error',
  async (_, method, model, launch) => {
    const { call, open, create, prompt } = started({ requestTimeoutMilliseconds: 300 })
    const id = await create(silentOn(method, launch()))
    const socket = open(id)
    await prompt(id, 'stub:long')
    await call('POST', `/api/conversations/${id}/switch_acp_model`, { model })
    await socket.until(kindOf('turn_end'))
    expect(socket.events.filter(kindOf('error')).map(({ update }) => update.message)).toStrictEqual([
      `The agent did not respond within 0.3 seconds. It reported: Waiting on ${method}`,
    ])
    expect(socket.events.filter(kindOf('turn_end')).at(-1)?.update.stopReason).toBe('error')
  },
)

test('an interrupt naming a prompt that waits for the session to start stops only that prompt, not a later one also waiting', async () => {
  const { call, open, create, promptWithId } = started({ requestTimeoutMilliseconds: 500 })
  const reloading = join(stateDirectory, `silent-once-${crypto.randomUUID()}`)
  const id = await create(silentOn('session/load', launchOf(), `STUB_SILENT_ONCE=${reloading}`))
  const socket = open(id)
  const restarting = call('POST', `/api/conversations/${id}/restart`)
  for (const deadline = Date.now() + 5_000; !existsSync(reloading); await Bun.sleep(10))
    if (Date.now() > deadline) throw new Error('The session did not start reloading')
  await promptWithId(id, 'hello', 'prompt-stopped')
  await promptWithId(id, 'hello', 'prompt-next')

  expect((await call('POST', `/api/conversations/${id}/interrupt`, { prompt_id: 'prompt-stopped' })).status).toBe(200)
  await socket.until(kindOf('turn_end'))
  expect(socket.events.filter(kindOf('turn_end')).map(({ update }) => update)).toEqual([
    { sessionUpdate: 'turn_end', stopReason: 'cancelled', promptId: 'prompt-stopped' },
  ])
  await restarting
  await socket.until(kindOf('turn_end'), 2)
  expect(socket.events.filter(kindOf('turn_end')).at(-1)?.update).toMatchObject({ promptId: 'prompt-next' })
  expect(socket.events.filter(kindOf('turn_end')).at(-1)?.update.stopReason).not.toBe('cancelled')
})

test('a Stop naming no prompt stops every prompt waiting for the session to start', async () => {
  const { call, open, create, prompt } = started({ requestTimeoutMilliseconds: 500 })
  const reloading = join(stateDirectory, `silent-once-${crypto.randomUUID()}`)
  const id = await create(silentOn('session/load', launchOf(), `STUB_SILENT_ONCE=${reloading}`))
  const socket = open(id)
  const restarting = call('POST', `/api/conversations/${id}/restart`)
  for (const deadline = Date.now() + 5_000; !existsSync(reloading); await Bun.sleep(10))
    if (Date.now() > deadline) throw new Error('The session did not start reloading')
  await prompt(id, 'first')
  await prompt(id, 'second')

  expect((await call('POST', `/api/conversations/${id}/interrupt`, {})).status).toBe(200)
  await socket.until(kindOf('turn_end'), 2)
  expect(socket.events.filter(kindOf('turn_end')).map(({ update }) => update.stopReason)).toEqual([
    'cancelled',
    'cancelled',
  ])
  await restarting
})

test('a restart while a timed-out adapter is still stopping brings the conversation back to a working session', async () => {
  const { call, open, create, prompt } = started({ requestTimeoutMilliseconds: 300 })
  const silentOnce = join(stateDirectory, `silent-once-${crypto.randomUUID()}`)
  const id = await create(
    silentOn('session/set_config_option', launchOf(), `STUB_SILENT_ONCE=${silentOnce}`, 'STUB_EXIT_DELAY_MS=700'),
  )
  const switching = call('POST', `/api/conversations/${id}/switch_acp_model`, { model: 'stub-large' })
  await Bun.sleep(500)
  const restarted = await call('POST', `/api/conversations/${id}/restart`)
  await switching
  expect(restarted.body).toMatchObject({ execution_status: 'idle' })
  expect((await call('GET', `/api/conversations/${id}`)).body).toMatchObject({ execution_status: 'idle' })
  const socket = open(id)
  await prompt(id, 'hello')
  await socket.until(kindOf('turn_end'))
  expect(socket.events.filter(kindOf('turn_end')).at(-1)?.update.stopReason).toBe('end_turn')
})

test('a conversation deleted while its timed-out adapter is still stopping logs no failure', async () => {
  await withTelemetryLines(async (lines) => {
    const { call, create } = started({ requestTimeoutMilliseconds: 300 })
    const id = await create(silentOn('session/set_config_option', launchOf(), 'STUB_EXIT_DELAY_MS=700'))
    const switching = call('POST', `/api/conversations/${id}/switch_acp_model`, { model: 'stub-large' })
    await Bun.sleep(500)
    expect((await call('DELETE', `/api/conversations/${id}`)).status).toBe(200)
    await switching
    await Bun.sleep(200)
    expect(lines.filter((line) => line['event.name'] === 'agent.adapter_failed')).toStrictEqual([])
  })
})

test('a request in flight when another one times out fails at once with the same timeout, which is logged once', async () => {
  await withTelemetryLines(async (lines) => {
    const { call, create } = started({ requestTimeoutMilliseconds: 500 })
    const id = await create(silentOn('session/set_config_option', launchOf()))
    const first = call('POST', `/api/conversations/${id}/switch_acp_model`, { model: 'stub-large' })
    await Bun.sleep(400)
    const secondSentAt = performance.now()
    const second = await call('POST', `/api/conversations/${id}/switch_acp_model`, { model: 'stub-default' })
    expect(performance.now() - secondSentAt).toBeLessThan(350)
    const timedOut = {
      error: 'The agent did not respond within 0.5 seconds. It reported: Waiting on session/set_config_option',
    }
    expect((await first).body).toStrictEqual(timedOut)
    expect(second.body).toStrictEqual(timedOut)
    await Bun.sleep(700)
    const failures = lines.filter((line) => line['event.name'] === 'agent.adapter_failed')
    expect(failures.map((failure) => failure['adapter.unanswered_method'])).toStrictEqual(['session/set_config_option'])
  })
})

test('a prompt sent while a turn runs waits for it and gets its own turn end', async () => {
  const hello = (turn: number) => `[t${turn}] Hello from the stub (model stub-default, mode bypassPermissions).`
  const { call, open, create, prompt } = started()
  const id = await create(launchOf())
  const socket = open(id)
  await prompt(id, 'stub:linger first')
  expect((await call('GET', `/api/conversations/${id}`)).body).toMatchObject({ execution_status: 'running' })
  await prompt(id, 'second')
  await socket.until(kindOf('turn_end'), 2)
  const firstTurnEnd = socket.events.findIndex(kindOf('turn_end'))
  expect(textOf(socket.events.slice(0, firstTurnEnd))).toBe(hello(1))
  expect(textOf(socket.events.slice(firstTurnEnd))).toBe(hello(2))
  expect(socket.events.filter(kindOf('turn_end')).map(({ update }) => update.stopReason)).toEqual([
    'end_turn',
    'end_turn',
  ])
})

test('requests without the session key are refused, /ready is open, a socket that never authenticates is closed', async () => {
  const agent = startAgent({ apiKey, port: 0, authTimeoutMilliseconds: 100 })
  running.push(agent)
  const { call, create } = clientOf(agent.port)
  expect(await call('GET', '/ready', undefined, '')).toEqual({
    status: 200,
    body: { status: 'ready', agentVersion: 'dev', protocolVersion: 2 },
  })
  expect((await call('POST', '/api/conversations', launchOf(), 'wrong')).status).toBe(401)
  expect((await call('POST', '/api/conversations', launchOf(), apiKey.replace(/.$/, 'x'))).status).toBe(401)
  const silent = new WebSocket(`ws://localhost:${agent.port}/sockets/events/${await create(launchOf())}`)
  const closed = new Promise((resolve) => silent.addEventListener('close', (event) => resolve(event.code)))
  expect(await Promise.race([closed, Bun.sleep(2_000).then(() => 'still open')])).toBe(1008)
  expect((await call('POST', '/api/conversations', { agent: { acp_command: 'node' } })).status).toBe(400)
})

const answerOf = (events: AgentEvent[]) => JSON.parse(/answer:(\{.*?\}) /.exec(textOf(events))?.[1] ?? 'null')

test('a Claude Code question waits for an answer: a pick, a free answer and a skip reach the adapter in its field names', async () => {
  const { call, open, create, prompt } = started()
  const id = await create(launchOf())
  const socket = open(id)
  const answerTo = (questionId: string, body: object) =>
    call('POST', `/api/conversations/${id}/questions/${questionId}`, body)

  await prompt(id, 'stub:ask')
  const questionId = await questionAt(socket, 1)
  const question = {
    questionId,
    toolCallId: 'ask-1',
    kind: 'question',
    questions: [
      {
        id: 'question_0',
        header: 'Database',
        text: 'Which database should we use?',
        options: [
          { value: 'Postgres', label: 'Postgres', description: 'Relational' },
          { value: 'SQLite', label: 'SQLite', description: 'Embedded' },
        ],
        multi: false,
        free: true,
      },
    ],
  }
  expect(socket.events.find(kindOf('question'))).toMatchObject({
    completed: false,
    update: { sessionUpdate: 'question', ...question },
  })
  expect((await answerTo(questionId, { approve: true })).status).toBe(400)
  expect((await answerTo(questionId, { answers: { question_0: 'SQLite' }, answeredBy: 'member-1' })).status).toBe(200)
  await socket.until(kindOf('turn_end'))
  expect(answerOf(socket.events)).toEqual({ action: 'accept', content: { question_0: 'SQLite' } })
  expect(socket.events.find(kindOf('question_answered'))).toMatchObject({
    completed: true,
    update: {
      sessionUpdate: 'question_answered',
      ...question,
      answers: { question_0: 'SQLite' },
      answeredBy: 'member-1',
    },
  })
  expect((await answerTo(questionId, { answers: { question_0: 'Postgres' } })).status).toBe(409)

  await prompt(id, 'stub:ask')
  expect((await answerTo(await questionAt(socket, 2), { answers: {}, free: { question_0: 'MySQL' } })).status).toBe(200)
  await socket.until(kindOf('turn_end'), 2)
  expect(answerOf(socket.events.slice(-4))).toEqual({ action: 'accept', content: { question_0_custom: 'MySQL' } })
  expect(socket.events.filter(kindOf('question_answered')).at(-1)?.update).toMatchObject({
    answers: {},
    free: { question_0: 'MySQL' },
  })

  await prompt(id, 'stub:ask')
  await answerTo(await questionAt(socket, 3), { answers: {} })
  await socket.until(kindOf('turn_end'), 3)
  expect(answerOf(socket.events.slice(-4))).toEqual({ action: 'decline' })
})

test('a Codex form of three questions is normalized and a free answer picks "None of the above" with its note', async () => {
  const { call, open, create, prompt } = started()
  const id = await create(launchOf())
  const socket = open(id)
  await prompt(id, 'stub:ask-codex')
  const questionId = await questionAt(socket, 1)
  expect(socket.events.find(kindOf('question'))?.update.questions).toEqual([
    {
      id: 'db',
      header: 'Database',
      text: 'Which database should I use?',
      options: [
        { value: 'Postgres', label: 'Postgres', description: 'Relational' },
        { value: 'SQLite', label: 'SQLite', description: 'File' },
      ],
      multi: false,
      free: true,
    },
    {
      id: 'lang',
      header: 'Language',
      text: 'Which language?',
      options: [
        { value: 'TypeScript', label: 'TypeScript' },
        { value: 'Go', label: 'Go' },
      ],
      multi: false,
      free: true,
    },
    {
      id: 'ci',
      header: 'CI',
      text: 'Which CI?',
      options: [
        { value: 'GitHub Actions', label: 'GitHub Actions' },
        { value: 'None', label: 'None' },
      ],
      multi: false,
      free: true,
    },
  ])
  await call('POST', `/api/conversations/${id}/questions/${questionId}`, {
    answers: { db: 'SQLite', lang: 'Go' },
    free: { lang: 'Go 1.26', ci: 'CircleCI' },
  })
  await socket.until(kindOf('turn_end'))
  expect(answerOf(socket.events)).toEqual({
    action: 'accept',
    content: { db: 'SQLite', lang: 'Go', lang_note: 'Go 1.26', ci: 'None of the above', ci_note: 'CircleCI' },
  })
})

test('Stop, the adapter withdrawing the request and the turn end close a waiting question; late answers are refused', async () => {
  const { call, open, create, prompt } = started()
  const id = await create(launchOf())
  const socket = open(id)
  await prompt(id, 'stub:ask')
  const questionId = await questionAt(socket, 1)
  expect((await call('POST', `/api/conversations/${id}/interrupt`, {})).status).toBe(200)
  await socket.until(kindOf('turn_end'))
  expect(socket.events.find(kindOf('question_closed'))).toMatchObject({
    completed: true,
    update: { sessionUpdate: 'question_closed', questionId, kind: 'question', reason: 'stopped' },
  })
  expect(socket.events.findLast(kindOf('turn_end'))?.update).toEqual({
    sessionUpdate: 'turn_end',
    stopReason: 'cancelled',
  })
  const late = await call('POST', `/api/conversations/${id}/questions/${questionId}`, {
    answers: { question_0: 'SQLite' },
  })
  expect(late.status).toBe(409)

  await prompt(id, 'stub:ask stub:withdraw')
  const withdrawn = await questionAt(socket, 2)
  await socket.until(kindOf('turn_end'), 2)
  expect(socket.events.filter(kindOf('question_closed')).at(-1)?.update).toMatchObject({
    questionId: withdrawn,
    reason: 'cancelled',
  })
  expect(answerOf(socket.events.slice(-4))).toEqual({ action: 'cancel' })
  expect(socket.events.findLast(kindOf('turn_end'))?.update.stopReason).toBe('end_turn')

  await prompt(id, 'hello')
  await socket.until(kindOf('turn_end'), 3)
  expect(textOf(socket.events)).toEndWith('[t3] Hello from the stub (model stub-default, mode bypassPermissions).')
})

test.each([
  ['Claude Code', [], 'max', 'low'],
  ['Codex', ['STUB_FLAVOUR=codex'], 'high', 'xhigh'],
])(
  '%s effort: a launch with only a thought level sets it, a switch with only a thought level changes it on the same session, an unlisted level is ignored',
  async (_tool, flavour, launched, switched) => {
    const { call, open, create, prompt } = started()
    const id = await create(
      launchOf({ acp_command: ['env', ...flavour, ...stubCommand.slice(1)], acp_thought_level: launched }),
    )
    const socket = open(id)
    await prompt(id, 'stub:effort')
    await socket.until(kindOf('turn_end'))
    expect(textOf(socket.events)).toStartWith(`[t1] Effort ${launched}. `)
    const switchEffort = (thoughtLevel: string) =>
      call('POST', `/api/conversations/${id}/switch_acp_model`, { thoughtLevel })
    expect((await switchEffort(switched)).status).toBe(200)
    expect((await switchEffort('extreme')).status).toBe(200)
    const effortOf = (event: AgentEvent | undefined) =>
      (event?.update.configOptions as { category?: string; currentValue: string }[] | undefined)?.find(
        (option) => option.category === 'thought_level',
      )?.currentValue
    expect(
      effortOf((await socket.until(kindOf('config_option_update'), 3)).findLast(kindOf('config_option_update'))),
    ).toBe(switched)
    await prompt(id, 'stub:effort')
    await socket.until(kindOf('turn_end'), 2)
    expect(textOf(socket.events.slice(-4))).toContain(`[t2] Effort ${switched}. `)
    expect(socket.events.filter(kindOf('session_started'))).toHaveLength(1)
  },
)

test('a Codex session selects full access among its listed modes', async () => {
  const { open, create, prompt } = started()
  const modes = 'STUB_MODES=read-only,workspace-write,agent,agent-full-access'
  const id = await create(launchOf({ acp_command: ['env', modes, ...stubCommand.slice(1)] }))
  const socket = open(id)
  await prompt(id, 'hello')
  await socket.until(kindOf('turn_end'))
  expect(textOf(socket.events)).toBe('[t1] Hello from the stub (model stub-default, mode agent-full-access).')
})

test('a sub-conversation answers its own questions with a free assumption where the form has one', async () => {
  const { open, create, prompt } = started()
  const id = await create({ ...launchOf(), parent_conversation_id: crypto.randomUUID() })
  const socket = open(id)
  const assumption = 'No member is available; decide yourself and state your assumption.'
  await prompt(id, 'stub:ask')
  await socket.until(kindOf('turn_end'))
  expect(answerOf(socket.events)).toEqual({ action: 'accept', content: { question_0_custom: assumption } })
  expect(socket.events.find(kindOf('question_answered'))?.update).toMatchObject({
    kind: 'question',
    answers: {},
    free: { question_0: assumption },
  })

  await prompt(id, 'stub:ask-codex')
  await socket.until(kindOf('turn_end'), 2)
  expect(answerOf(socket.events.slice(-4)).content).toEqual({
    db: 'None of the above',
    db_note: assumption,
    lang: 'None of the above',
    lang_note: assumption,
    ci: 'None of the above',
    ci_note: assumption,
  })
  expect(socket.events.filter(kindOf('question'))).toEqual([])
})

test('the question form shapes are keyed by the harness ids of the registry', () => {
  expect(Object.keys(formShapes)).toEqual(['claude-code', 'codex'])
})

test('an attachment of 100 MB, the largest a member may send, is saved whole from pieces each well under the default request limit', async () => {
  const { call, create } = started()
  const id = await create(launchOf())
  const pieceBytes = 2 * 1024 * 1024
  const piece = Buffer.alloc(pieceBytes, 7).toString('base64')
  let saved = { status: 0, body: {} as Record<string, unknown> }
  for (let offset = 0; offset < maximumAttachmentBytes; offset += pieceBytes)
    saved = await call('POST', `/api/conversations/${id}/attachment_pieces`, {
      id: 'largest',
      name: 'layers.psd',
      content: piece,
      offset,
      isLast: offset + pieceBytes >= maximumAttachmentBytes,
    })
  expect(saved.status).toBe(200)
  expect(statSync(String(saved.body.path)).size).toBe(maximumAttachmentBytes)
})
