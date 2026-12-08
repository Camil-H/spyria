import { openPageAs } from '../stack'
import {
  addCredential,
  boundingBoxOf,
  chipOf,
  expect,
  foldOf,
  forEachHarness,
  leadInFoldOf,
  llmSectionOf,
  mainOf,
  messageContaining,
  messageItemsOf,
  newHarnessChat,
  newRuntimeChat,
  openChat,
  openProfile,
  type Page,
  research,
  sendMessage,
  sidebarOf,
  machineTest as test,
  workingFoldOf,
  workingIndicatorOf,
} from './fixtures'

const thinking = 'I will check the toolchain, then fix the totals.'
const fixedText = 'Fixed the totals and added the tax line.'
const createTotals = `python3 --version && printf 'export const total = 1\\n' > totals.ts`
const fixSteps = (commandPrefix = '', thinkingHold?: string) => [
  { think: thinking, hold: thinkingHold },
  { command: `${commandPrefix}${createTotals}` },
  {
    edit: {
      path: 'totals.ts',
      oldText: 'export const total = 1\n',
      newText: 'export const total = 2\nexport const tax = 0.2\n',
    },
  },
]
const failingCommand = `bash -c 'echo step one; echo step two; exit 3'`
const stepButtonOf = (page: Page, name: string | RegExp) => messageItemsOf(page).getByRole('button', { name })
const openCommandStep = async (page: Page, command: string) => {
  const step = messageContaining(page, `$ ${command}`)
  await step.getByRole('button', { expanded: false }).click()
  return step
}

test.describe('Steps', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
  })

  forEachHarness((harness) => {
    test(`As a prompter, I follow the agent’s steps live while it works, then see them folded before its answer [${harness.name}]`, {
      tag: ['@spec-10', '@spec-21', '@spec-25', ...(harness.name === 'Codex' ? [] : ['@smoke'])],
    }, async ({ page, agentScript, release, heldCommand, machine }) => {
      if (harness.name === 'Pi') {
        await openChat(page, 'Research')
        const steps = fixSteps(`${heldCommand('command')} && `, 'thinking')
        await agentScript(research, { steps, text: fixedText, hold: 'answer' })
        await sendMessage(page, 'Fix the totals')

        await expect(messageContaining(page, 'Thinking…')).toHaveCount(1)
        await release('thinking')
        const command = messageContaining(page, 'python3 --version')
        await expect(command.getByRole('img', { name: 'Running' })).toBeVisible()
        await release('command')
        await workingFoldOf(page, 3).click()
        await expect(command.getByRole('img', { name: 'Succeeded' })).toBeVisible()
        await expect(command).toContainText('exit 0')
        await expect(messageContaining(page, 'Edited totals.ts +2 −1')).toHaveCount(1)
        await expect(workingIndicatorOf(page)).toBeVisible()
        await expect(messageContaining(page, fixedText)).toHaveCount(0)
        await release('answer')
        await expect(messageContaining(page, fixedText)).toHaveCount(1)
        await expect(foldOf(page, 3)).toHaveAttribute('aria-expanded', 'true')
        return
      }
      await newHarnessChat(page, harness, `${harness.name} steps`, { machine })
      if (harness.name === 'Claude Code') {
        await sendMessage(page, 'stub:tools stub:linger')
        await expect(messageContaining(page, '[t1]')).toBeVisible()
        await expect(workingIndicatorOf(page)).toBeVisible()
        await release('linger')
        await expect(foldOf(page, 2)).toBeVisible()
        await expect(workingIndicatorOf(page)).toHaveCount(0)
        await test.step('the finished turn folds the text and steps before the answer into one line', async () => {
          await expect(messageItemsOf(page)).toHaveCount(3)
          await expect(messageItemsOf(page).nth(1)).toContainText(/^Worked for .+ · 2 steps$/)
          await expect(messageItemsOf(page).nth(2)).toContainText('Hello from the stub')
          await expect(messageItemsOf(page).nth(2)).not.toContainText('[t1]')
        })
        await foldOf(page, 2).click()
        await expect(messageItemsOf(page).nth(2)).toContainText('[t1]')
        const edit = messageContaining(page, 'Edited app.ts +1 −1')
        await expect(edit).toHaveCount(1)
        await edit.getByRole('button').click()
        await expect(edit).toContainText('one')
        await expect(edit).toContainText('two')
        const failedCommand = messageContaining(page, '$ npm test')
        await expect(failedCommand).toContainText('Failed')
        await expect(failedCommand).not.toContainText('exit 1')
        await expect(mainOf(page)).not.toContainText('$ Terminal')
        await expect(messageContaining(page, 'Hello from the stub')).toHaveCount(1)

        await page.reload()
        await expect(messageContaining(page, 'Hello from the stub')).toHaveCount(1)
        await expect(messageContaining(page, '[t1]')).toHaveCount(1)
        return
      }
      await sendMessage(page, 'stub:read stub:tools stub:linger')
      const permission = 'permission:allow-always'
      await leadInFoldOf(page, permission, 2).click()
      await expect(messageContaining(page, '$ npm test').getByRole('img', { name: 'Failed' })).toBeVisible()
      await expect(messageContaining(page, 'Read notes.md')).toBeVisible()
      await expect(page.getByRole('status', { name: 'Agent is working' })).toBeVisible()
      await release('linger')
      await expect(page.getByRole('status', { name: 'Agent is working' })).toHaveCount(0)
      await expect(foldOf(page, 3)).toHaveAttribute('aria-expanded', 'false')
      await foldOf(page, 3).click()
      await expect(leadInFoldOf(page, permission, 2)).toHaveAttribute('aria-expanded', 'true')
      await expect(messageContaining(page, 'Read notes.md')).toBeVisible()
      const command = messageContaining(page, '$ npm test')
      await expect(command.getByRole('img', { name: 'Failed' })).toBeVisible()
      await expect(messageItemsOf(page).getByRole('img', { name: 'Running' })).toHaveCount(0)
      await expect(mainOf(page)).not.toContainText('$ Terminal')
      await expect(mainOf(page)).not.toContainText('Read File')
    })
  })

  test.describe(() => {
    test.beforeEach(async ({ page }) => {
      await openChat(page, 'Research')
    })

    test('As a prompter, I see the steps fold into one line above the answer, expand in order, stay open after a reload, and open the reasoning text and a file edit’s added and removed lines', {
      tag: ['@spec-10'],
    }, async ({ page, agentScript }) => {
      await agentScript(research, { steps: fixSteps(), text: fixedText })
      await sendMessage(page, 'Fix the totals')

      await expect(foldOf(page, 3)).toBeVisible()
      await expect(workingIndicatorOf(page)).toHaveCount(0)
      await expect(messageItemsOf(page)).toHaveCount(3)
      await expect(messageItemsOf(page).nth(1)).toContainText(/^Worked for .+ · 3 steps$/)
      await expect(messageItemsOf(page).nth(2)).toContainText(fixedText)
      await foldOf(page, 3).click()
      await expect(foldOf(page, 3)).toHaveAttribute('aria-expanded', 'true')
      await expect(messageItemsOf(page)).toHaveCount(6)
      await expect(messageItemsOf(page).nth(2)).toContainText(/Thought for .+s/)
      await expect(messageItemsOf(page).nth(3)).toContainText('python3 --version')
      await expect(messageItemsOf(page).nth(4)).toContainText('Edited totals.ts +2 −1')
      await expect(messageItemsOf(page).nth(5)).toContainText(fixedText)

      await page.reload()
      await expect(foldOf(page, 3)).toHaveAttribute('aria-expanded', 'true')
      await expect(messageItemsOf(page)).toHaveCount(6)

      await expect(mainOf(page).getByText(thinking)).toHaveCount(0)
      await stepButtonOf(page, /Thought for .+s/).click()
      await expect(mainOf(page).getByText(thinking)).toBeVisible()
      await stepButtonOf(page, 'Edited totals.ts +2 −1').click()
      const diff = mainOf(page).getByRole('region', { name: 'Diff' })
      await expect(diff).toContainText('- export const total = 1')
      await expect(diff).toContainText('+ export const total = 2')
      await expect(diff).toContainText('+ export const tax = 0.2')
    })

    test('As a prompter, I open the steps of the answer at the bottom of the chat and the line I clicked stays where it is', {
      tag: ['@spec-10'],
    }, async ({ page, agentScript }) => {
      await page.setViewportSize({ width: 1280, height: 400 })
      await agentScript(research, { steps: fixSteps(), text: fixedText })
      await sendMessage(page, 'Fix the totals')
      await expect(foldOf(page, 3)).toBeInViewport()
      await expect(workingIndicatorOf(page)).toHaveCount(0)
      const { y: foldTop } = await boundingBoxOf(foldOf(page, 3))

      await foldOf(page, 3).click()
      await expect(messageItemsOf(page)).toHaveCount(6)
      expect((await boundingBoxOf(foldOf(page, 3))).y).toBe(foldTop)
    })

    test('As a member, I see a turn that ended without a closing reply folded under "Worked for … · N steps", with the agent’s last note and the step after it visible', {
      tag: ['@spec-10'],
    }, async ({ page, agentScript }) => {
      const note = 'Host side pushed. Now the server…'
      await agentScript(research, {
        steps: [{ command: 'echo host' }, { command: 'echo pushed' }, { command: 'echo server', say: note }],
        text: '',
      })
      await sendMessage(page, 'Push both sides')

      await expect(foldOf(page, 2)).toHaveAttribute('aria-expanded', 'false')
      await expect(workingIndicatorOf(page)).toHaveCount(0)
      await expect(messageItemsOf(page)).toHaveCount(4)
      await expect(messageItemsOf(page).nth(2)).toContainText(note)
      await expect(messageItemsOf(page).nth(3)).toContainText('$ echo server')
      await expect(mainOf(page)).not.toContainText('$ echo host')
    })

    test('As a prompter, I read what the agent wrote between its steps in order, a short lead-in heading the steps it introduces, the finished turn folding it all above the answer, and a link or a search hit on that text opening the folds around it', {
      tag: ['@spec-10', '@spec-52', '@spec-55'],
    }, async ({ page, agentScript }) => {
      const leadIn = 'Let me check the totals'
      const decision =
        'The totals were wrong because the parser dropped the tax line, so the parser is what I fix next.'
      await agentScript(research, {
        steps: [
          { command: 'echo one', say: `${leadIn}:` },
          { command: 'echo two' },
          { command: 'echo three', say: decision },
          { command: 'echo four' },
        ],
        text: fixedText,
      })
      await sendMessage(page, 'Fix the totals')

      await expect(foldOf(page, 4)).toHaveAttribute('aria-expanded', 'false')
      await expect(workingIndicatorOf(page)).toHaveCount(0)
      await expect(messageItemsOf(page)).toHaveCount(3)
      await expect(messageItemsOf(page).nth(2)).toContainText(fixedText)
      await expect(mainOf(page)).not.toContainText(decision)
      await foldOf(page, 4).click()
      await expect(messageItemsOf(page)).toHaveCount(6)
      await expect(messageItemsOf(page).nth(2)).toContainText(`${leadIn}:`)
      await expect(messageItemsOf(page).nth(3)).toContainText(decision)
      await expect(messageItemsOf(page).nth(4)).toContainText(/^Worked for .+ · 2 steps$/)
      await expect(mainOf(page)).not.toContainText('$ echo one')
      await leadInFoldOf(page, leadIn, 2).click()
      await expect(messageContaining(page, '$ echo one')).toHaveCount(1)
      await expect(messageContaining(page, '$ echo two')).toHaveCount(1)

      await test.step('a link to the decision or to the lead-in opens the folds that hold it, the message marked', async () => {
        const decisionId = await messageContaining(page, decision).getAttribute('data-message-id')
        const leadInId = await messageContaining(page, `${leadIn}:`).getAttribute('data-message-id')
        await foldOf(page, 4).click()
        await expect(mainOf(page)).not.toContainText(decision)
        const linkTo = (id: string | null) => {
          const url = new URL(page.url())
          url.search = new URLSearchParams({ message: id ?? '' }).toString()
          return url.toString()
        }
        await page.goto(linkTo(decisionId))
        await expect(foldOf(page, 4)).toHaveAttribute('aria-expanded', 'true')
        await expect(messageContaining(page, decision)).toHaveAttribute('aria-current', 'true')
        await page.goto(linkTo(leadInId))
        await expect(foldOf(page, 4)).toHaveAttribute('aria-expanded', 'true')
        await expect(messageContaining(page, `${leadIn}:`)).toHaveAttribute('aria-current', 'true')
      })

      await test.step('a search hit on the decision or on the lead-in opens the folds that hold it, the match found', async () => {
        for (const words of ['dropped the tax line', 'check the totals:']) {
          await page.goto('/')
          await openChat(page, 'Research')
          await expect(foldOf(page, 4)).toHaveAttribute('aria-expanded', 'false')
          await sidebarOf(page).getByRole('button', { name: 'Search', exact: true }).click()
          const searchDialog = page.getByRole('dialog', { name: 'Search messages' })
          await searchDialog.getByRole('searchbox', { name: 'Search messages' }).fill(words)
          const results = searchDialog.getByRole('list', { name: 'Search results' })
          await expect(results.getByRole('button')).toHaveCount(1)
          await page.keyboard.press('Enter')
          await expect(foldOf(page, 4)).toHaveAttribute('aria-expanded', 'true')
          await expect(mainOf(page).getByRole('search', { name: 'Find in this chat' }).locator('output')).toHaveText(
            '1 of 1',
          )
        }
      })
    })

    test('As a member, I watch a running turn fold its finished steps under "Working · N steps", the running step showing below the fold', {
      tag: ['@spec-10'],
    }, async ({ page, agentScript, heldCommand, release }) => {
      const running = `${heldCommand('tests')} && echo tested`
      await agentScript(research, { steps: [...fixSteps(), { command: running }], text: fixedText })
      await sendMessage(page, 'Fix the totals and test them')

      await expect(workingFoldOf(page, 3)).toHaveAttribute('aria-expanded', 'false')
      const runningStep = messageContaining(page, `$ ${running}`)
      await expect(runningStep.getByRole('img', { name: 'Running' })).toBeVisible()
      await expect(messageItemsOf(page).nth(1)).toContainText('Working · 3 steps')
      await expect(messageItemsOf(page).nth(2)).toContainText(running)
      await expect(mainOf(page)).not.toContainText('Edited totals.ts')
      await release('tests')
      await expect(foldOf(page, 4)).toBeVisible()
      await expect(messageItemsOf(page)).toHaveCount(3)
      await expect(messageItemsOf(page).nth(2)).toContainText(fixedText)
    })

    test('As a member, I open a running turn’s fold, and it stays open as new steps arrive and when the turn ends', {
      tag: ['@spec-10'],
    }, async ({ page, agentScript, heldCommand, release }) => {
      await agentScript(research, {
        steps: [
          { command: 'echo one' },
          { command: 'echo two' },
          { command: heldCommand('three') },
          { command: 'echo four' },
        ],
        text: fixedText,
      })
      await sendMessage(page, 'Count to four')

      await workingFoldOf(page, 2).click()
      await expect(workingFoldOf(page, 2)).toHaveAttribute('aria-expanded', 'true')
      await expect(messageContaining(page, '$ echo two')).toHaveCount(1)
      await release('three')
      await expect(foldOf(page, 4)).toHaveAttribute('aria-expanded', 'true')
      await expect(messageContaining(page, '$ echo four')).toHaveCount(1)
      await expect(messageContaining(page, fixedText)).toHaveCount(1)
      await page.reload()
      await expect(foldOf(page, 4)).toHaveAttribute('aria-expanded', 'true')
    })

    test('As a prompter, I open a successful command’s output on click, and a failing one shows exit 3 and its last lines at once', {
      tag: ['@spec-10'],
    }, async ({ page, agentScript }) => {
      await agentScript(research, { steps: [{ command: 'echo all good' }] })
      await sendMessage(page, 'Run the good command')
      const good = stepButtonOf(page, 'echo all good')
      await expect(good).toBeVisible()
      await expect(workingIndicatorOf(page)).toHaveCount(0)
      await expect(mainOf(page).getByText('all good', { exact: true })).toHaveCount(0)
      await good.click()
      await expect(mainOf(page).getByText('all good', { exact: true })).toBeVisible()

      await agentScript(research, { steps: [{ command: failingCommand }] })
      await sendMessage(page, 'Run the failing command')
      const failing = messageContaining(page, failingCommand)
      await expect(failing.getByRole('img', { name: 'Failed' })).toBeVisible()
      await expect(failing).toContainText('exit 3')
      await expect(failing).toContainText('step two')
    })

    test('As a prompter, I read Markdown answers with tables, highlighted code with copy (✓ Copied for a moment, the code in the clipboard), links with their domain, raw HTML as text and images on click', {
      tag: ['@spec-10', '@spec-25', '@stage-g'],
    }, async ({ page, context, agentScript }) => {
      await context.grantPermissions(['clipboard-read', 'clipboard-write'])
      const answer = [
        '| Plan | Price |',
        '| --- | --- |',
        '| Team | 20 |',
        '',
        '```ts',
        'const total = 1',
        '```',
        '',
        'See [the pricing](https://docs.example.com/pricing).',
        '',
        '<script>window.spyriaInjected = true</script>',
        '',
        'Inline <img src="x" onerror="window.spyriaInjected = true"> tag.',
        '',
        '![Chart](https://images.example.com/chart.png)',
      ].join('\n')
      await agentScript(research, { text: answer })
      await sendMessage(page, 'Show the pricing')

      const reply = messageContaining(page, 'See the pricing')
      await expect(reply.getByRole('table')).toBeVisible()
      await expect(workingIndicatorOf(page)).toHaveCount(0)
      await expect(reply.getByRole('cell', { name: 'Team' })).toBeVisible()
      await expect(reply.locator('code .hljs-keyword').first()).toHaveText('const')
      const copyCode = reply.getByRole('button', { name: 'Copy code' })
      await expect(copyCode).toHaveText('Copy')
      await copyCode.click()
      await expect(copyCode).toHaveText('✓ Copied')
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('const total = 1')
      await expect(copyCode).toHaveText('Copy', { timeout: 4000 })
      const link = reply.getByRole('link', { name: /the pricing/ })
      await expect(link).toContainText('docs.example.com')
      await expect(link).toHaveAttribute('rel', 'noopener noreferrer')
      await expect(link).toHaveAttribute('target', '_blank')
      await expect(reply).toContainText('<script>window.spyriaInjected = true</script>')
      await expect(reply).toContainText('<img src="x" onerror="window.spyriaInjected = true">')
      expect(
        await page.evaluate(() => (window as Window & { spyriaInjected?: boolean }).spyriaInjected),
      ).toBeUndefined()
      await expect(reply.locator('img')).toHaveCount(0)
      await reply.getByRole('button', { name: 'Load image from images.example.com' }).click()
      await expect(reply.locator('img')).toHaveAttribute('src', 'https://images.example.com/chart.png')
    })

    test('As a prompter, I see a running command’s output live in its step, then its exit code', {
      tag: ['@spec-40'],
    }, async ({ page, agentScript, heldCommand, release }) => {
      const command = `${heldCommand('start')} && printf 'running 3 tests\\n' && ${heldCommand('tests')} && printf '3 passed\\n'`
      await agentScript(research, { steps: [{ command }], text: 'The tests pass.' })
      await sendMessage(page, 'Run the tests')
      const step = await openCommandStep(page, command)
      await expect(step).toContainText('No output yet')
      await release('start')
      const output = step.locator('pre')
      await expect(output).toContainText('running 3 tests')
      await expect(step).not.toContainText('No output yet')
      await expect(step.getByRole('img', { name: 'Running' })).toBeVisible()
      await expect(output).not.toContainText(/running 3 tests\s+3 passed/)
      await release('tests')
      await expect(output).toContainText(/running 3 tests\s+3 passed/)
      await expect(step).toContainText('exit 0')
    })
  })

  test('As a prompter with only an Anthropic key, I get Pi on Sonnet 5.5: the command step streams its output, then the answer', {
    tag: ['@spec-25'],
  }, async ({ browser, workerStack, agentScript, release, heldCommand }) => {
    const bobPage = await openPageAs(browser, workerStack, 'member-bob')
    await openProfile(bobPage, 'LLM keys')
    await addCredential(bobPage, { provider: 'Anthropic', secret: `fake-key-${crypto.randomUUID()}` })
    await expect(llmSectionOf(bobPage).getByRole('listitem').filter({ hasText: 'Anthropic' })).toBeVisible()
    const chatId = await newRuntimeChat(bobPage, 'Bob on Anthropic')
    const commandText = `echo one; ${heldCommand('command')}; echo two`
    await agentScript(chatId, { steps: [{ command: commandText }], text: 'Answered on Sonnet 5.5.' })
    await sendMessage(bobPage, 'Run it on Pi')

    const command = messageContaining(bobPage, commandText)
    await expect(command.getByRole('img', { name: 'Running' })).toBeVisible()
    await release('command')
    await expect(command.getByRole('img', { name: 'Succeeded' })).toBeVisible()
    await expect(messageContaining(bobPage, 'Answered on Sonnet 5.5.')).toHaveCount(1)
    await expect(workingIndicatorOf(bobPage)).toHaveCount(0)
    await expect(chipOf(bobPage, 'spyria')).toHaveText('Sonnet 5.5 (medium)')
    await command.getByRole('button', { name: commandText }).click()
    await expect(command).toContainText('one')
    await expect(command).toContainText('two')
    await bobPage.context().close()
  })
})
