import { ShortcutKeys } from '@spyria/ui'
import { useState } from 'react'
import { SpiresBackground } from './SpiresBackground.tsx'

const greetings = [
  'Quiet in here. Your agents are standing by.',
  'Nothing open yet. The best ideas start as a message.',
  'All caught up? Then it is a fine time to start something.',
  "That email you keep putting off? Let's draft it together.",
  'A blank page is easier with someone to think out loud with.',
  'Meeting in ten minutes? Get the summary in two.',
  'Big project, small first step. Start a chat.',
  'Your to-do list called. It would like to be shorter.',
  'Ask the question you were saving for later.',
  'Coffee ready? The agents already are.',
  'One good question beats ten long meetings.',
  'Clean slate. What should be done by tonight?',
  'Ideas are cheap here. Try three.',
  'Start rough. The second draft is where the help comes in.',
  'Got a messy doc? Bring it here and make it tidy.',
  'The best plans start as a quick message.',
  'Somewhere a spreadsheet is waiting to make sense.',
  'Hand off the busywork. Keep the interesting part.',
  'Your team is one message away.',
  'Good work starts with a good conversation.',
]

const ShortcutHint = ({ keys, label }: { keys: string; label: string }) => (
  <span className="flex items-center gap-2">
    <span className="rounded-md border border-line bg-app px-1.5 py-0.5 text-xs">
      <ShortcutKeys keys={keys} />
    </span>
    {label}
  </span>
)

export const NoChatSelected = () => {
  const [greeting] = useState(() => greetings[Math.floor(Math.random() * greetings.length)])
  return (
    <div className="relative isolate flex h-full min-h-80 flex-col items-center justify-center overflow-hidden p-6">
      <div className="absolute inset-0 -z-10 opacity-50">
        <SpiresBackground />
      </div>
      <section className="flex max-w-sm flex-col items-center gap-3 rounded-2xl border border-card-edge bg-raised/80 p-8 text-center shadow-xl shadow-card-glow backdrop-blur-md">
        <h2 className="text-heading">Select a chat</h2>
        <p className="text-sm text-muted">{greeting}</p>
        <div className="mt-2 flex flex-col items-start gap-1.5 text-sm text-muted">
          <ShortcutHint keys="c" label="Start a new chat" />
          <ShortcutHint keys="/" label="Search the workspace" />
        </div>
      </section>
    </div>
  )
}
