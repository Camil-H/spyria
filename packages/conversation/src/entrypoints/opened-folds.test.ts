import { expect, test } from 'bun:test'
import type { ConversationItem } from '../queries/get-conversation.ts'
import { holdsMessage, withFoldOpening } from './opened-folds.ts'

type Fold = Extract<ConversationItem, { type: 'fold' }>

test('an opened fold is remembered once, last, and closing it forgets it', () => {
  expect(withFoldOpening(['a:0', 'b:0'], 'a:0', true)).toEqual(['b:0', 'a:0'])
  expect(withFoldOpening(['a:0', 'b:0'], 'a:0', false)).toEqual(['b:0'])
})

test('only the 200 most recently opened folds are remembered', () => {
  const opened = Array.from({ length: 200 }, (_, index) => `turn-${index}:0`)
  const remembered = withFoldOpening(opened, 'newest:0', true)
  expect(remembered).toHaveLength(200)
  expect(remembered[0]).toBe('turn-1:0')
  expect(remembered.at(-1)).toBe('newest:0')
})

test('a fold holds a message among its items, or the lead-in naming one of its inner folds, not its own lead-in', () => {
  const messageOf = (id: string) => ({ type: 'message', message: { id } }) as unknown as ConversationItem
  const foldOf = (id: string, leadInId: string | null, items: ConversationItem[]) =>
    ({
      type: 'fold',
      id,
      promptId: 'prompt',
      label: '',
      leadIn: leadInId && { id: leadInId },
      items,
    }) as unknown as Fold
  const leadInFold = foldOf('prompt:1', 'lead-in', [messageOf('step-1'), messageOf('step-2')])
  const turn = foldOf('prompt:turn:0', null, [leadInFold, messageOf('decision')])
  expect(holdsMessage(turn, 'decision')).toBe(true)
  expect(holdsMessage(turn, 'lead-in')).toBe(true)
  expect(holdsMessage(turn, 'step-2')).toBe(true)
  expect(holdsMessage(turn, 'answer')).toBe(false)
  expect(holdsMessage(leadInFold, 'lead-in')).toBe(false)
  expect(holdsMessage(leadInFold, 'step-1')).toBe(true)
})
