# 0047. Mobile is the responsive web app

## Context

Members want to follow and steer their agents away from their desk. Spyria already relays prompts to Pi on a Spyria runtime and to Claude Code and Codex on a member's machine, so one mobile client reaches all three harnesses. The vendors' own remote apps (Claude Remote Control, the Codex apps) go through the vendors' servers, outside Spyria's audit log, approvals and shared chats, and would compete with Spyria's session for the same conversation.

## Decision

- **No native app in v1.** The web app adapts below 768 px; above that, nothing changes.
- **One screen at a time.** The chat list is the home screen, a chat replaces it with a back button, and a chat's screens open full screen over it. Dialogs fill the screen; short choices open as a bottom sheet.
- **What each part becomes:**

| Part | On a narrow screen |
|---|---|
| Sidebar | The home screen; the resize handle and the collapse toggle go |
| Chats and projects | The same list; a + button at the bottom right opens a sheet to create a chat or a project |
| Chat | Full width, steps folded, the header trimmed; Enter adds a line and the Send button sends; opening a chat does not pop up the keyboard |
| Machine status | A note above the composer when the chat's machine is offline or asleep |
| Question, approval | A bar above the composer leads to the one waiting on you; buttons are 44 px tall on touch screens |
| Sidebar badges | The unread icons as on a wide screen. A badge for chats whose agent waits on you is a follow-up: an open question or approval is only streamed to an open chat, never stored, so the chat list cannot know of it until the server keeps it |
| Pull request card | Counts the changed files and lines and links to them on GitHub |
| Side panel | Replaced by a row under the chat header listing Files, Usage, Connected tools and Members, each opening full screen |
| Changes, Browser | Not on narrow screens: GitHub's diff reads well on a phone, and the agent's browser cannot be used on one |
| Settings, profile | As they are; wide tables scroll sideways |

- **Touch:** anything you tap is at least 44 px, and fields use 16 px text so phones do not zoom in.
- **Proof:** the Playwright project `phone` runs at 360 px with touch the stories of reading and prompting a chat, answering a question, approving a tool call, stopping a turn, the + button and a chat's screens.

## Consequences

- Every new screen works at 360 px or states why not; the guide [UI design](../guides/ui-design.md) says how.
- No push notifications: no service worker in v1, so a member sees an agent's question or approval when they open its chat.
- A web manifest for a home-screen icon stays optional and out of v1.
