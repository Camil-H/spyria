# Chats and sharing

How conversations are organized and shared in a workspace. Agent behaviour inside a runtime chat is in [Agents](./agents.md); dev chats on repositories are in [Dev mode](./dev-mode.md).

## Projects and chats

The sidebar lists the workspace's **projects** with their chats, then the **Loose chats** that belong to no project.
**New chat** asks up to three questions, and creates the chat once all of them are answered:

1. **Is it public, so everyone in the workspace can join?**
2. **Is it a team channel or an AI chat?**
3. **Does it need GitHub access?** For an AI chat only. Yes makes it a dev chat and shows the **Repository** and **Base branch** pickers (see [Dev mode](./dev-mode.md#creating-a-dev-chat)).

| Type | Who talks | Notes |
|---|---|---|
| **Channel** | members only | threads, "Start runtime from this message" |
| **Runtime** | members and an agent | with GitHub access, a dev chat on a repository |

The member who creates a chat owns it for good. The agent of a runtime chat runs in its owner's runtime (the header says **Agent acts as** *owner*), while each prompt's model and tool calls use the prompter's own key and accounts.

### Organizing chats

From a chat's menu, a member with the permission can **Move to** another project (or **No project**), rename, **Make private** / **Make public**, **Archive chat** or leave. Dragging a chat onto a project, or onto **Loose chats**, moves it too. Each member orders their own sidebar by dragging; this does not change anyone else's.

An archived chat loses its runtime and takes no new messages, uploads or retries ("This chat is archived: it takes no new messages"); a prompt still queued when it was archived gets no runtime. A project's menu offers **New chat**, **Rename project** and **Archive project**, which can **Archive with its chats** or **Archive, keep chats** (they move to Loose chats).

### Writing messages

- Each chat keeps one unsent draft per member, marked by a pencil icon in the sidebar.
- Ctrl+Enter (Cmd+Enter on a Mac) sends. Shift+Enter adds a new line. The Up arrow in an empty composer brings back your last message.
- Messages are Markdown. The composer shows the formatting as you type. Ctrl (Cmd) plus **B**, **I** or **U** makes the selection bold, italic or underlined, Ctrl+Shift+C makes it code and Ctrl+K a link; the same shortcut removes it. Tab and Shift+Tab nest and un-nest list items.
- Typing **@** lists the workspace's members. A mention only highlights the name: it sends no notification and gives no access to the chat.

A member sets their picture per workspace in **Profile > Account**. It must be a small PNG, JPEG or WebP image, and every member of the workspace can see it.

A message an agent posted in a channel for a member reads **Agent from** that member, with the agent's robot (see [Agents](./agents.md#posting-in-channels)).

### Editing and deleting

The author of a message can edit or delete it; in a runtime chat, only while it is still **Queued** for the agent (see [Agents](./agents.md#agent-chats)). A deleted message shows as "This message was deleted". Its attachments and all its text, edits included, are erased from the chat. Its last text stays only in the audit log, readable by members who can view it, as a **Deleted a message** record, until the audit retention erases it (see [Admin](./admin.md#audit-log)). Copies made earlier stay: a quote in a chat started from it, and what the agent already received.

### Attachments

The paperclip, a paste or a drop attaches files:

- Up to six files per message, 20 MB each.
- Images (PNG, JPEG, GIF, WebP), sounds, videos (MP4, WebM, QuickTime) and PDFs. The server checks the content, not the name, and refuses anything else, SVG and HTML included.
- Up to 120 MB of unsent files per member, erased after a day; up to 10 GB of attachments per workspace.
- Only members who can read the chat can open its attachments.

In a runtime chat, a prompt's attachments are saved in the runtime under `/workspace/attachments/`, outside the repository, and the agent can open them with its tools. Images up to 3.75 MB are also shown to the model directly (on Pi, when the model reads images), and sounds for a harness that reads them. Files of earlier messages, or quoted from another chat, are only named to the agent. Deleting a message does not remove its files from the runtime.

### Images in messages

The agent can show a file it made, or a screenshot it took with `take_screenshot` (see [Agents](./agents.md#screenshots)), with a Markdown image of its path, such as `![Sales chart](out/chart.png)`. Spyria shows images, sounds and videos up to 20 MB inline, only while the runtime is running. On a member's own machine, a file holding one of that member's sign-in tokens is not shown.

An image from a web address shows as a **Load image from** *site* button. It loads only on click, from your browser, so that site sees your address.

## Public and private chats

A **public** chat is open to every member of the workspace: anyone can read it, and anyone can post after **Join channel** (**Join chat** for an AI chat). **Browse public chats** lists the ones you have not joined. A **private** chat is visible only to its participants. Agents read public chats, never private ones (see [Agents](./agents.md#public-chats)). Forks and runtime chats started from a channel message start private.

Changing visibility needs **Rename, move and archive the chat, change its visibility**. When a chat becomes public, any participant whose role cannot read and post (such as a Reader) becomes a Prompter. In a public AI chat, anyone who joins prompts the agent on their own key, as described in [Prompts from someone other than the owner](#prompts-from-someone-other-than-the-owner). A session on the owner's machine still answers only its owner.

## Message actions

Pointing at a message shows its actions; an action you cannot take is not shown.

| Action | Where |
|---|---|
| **Reply in thread** | channels, top-level messages |
| **Reply** | all chats |
| **Start runtime from this message** | channels |
| **Copy message as context** / **Copy thread as context** | channels |
| **Copy link to message** | all chats |
| **Edit**, **Delete** | the author only; in a runtime chat, while queued |

**Reply** quotes a message in your next one. The quote shows the original's current text, so edits show in it and a deleted original shows as "This message was deleted". Clicking it goes to the original. In a runtime chat, the agent receives the quoted message with your prompt.

### Links to messages

**Copy link to message** copies an address that opens the chat on that message, or its thread for a thread reply. The link gives no access: someone who cannot read the chat lands on the workspace.

## Threads

In a channel, **Reply in thread** keeps replies under their root message, behind a toggle such as "3 replies · 1 new". A deleted root keeps its thread. Runtime chats have no threads.

## Search

**Search** (**/**) searches the messages of every chat you can read: public channels and the chats you take part in. Private chats you are not in, deleted messages, agent steps and archived chats are left out. It ignores case and lists the 30 newest matches.

**Find in this chat** (**F**) highlights matches in the loaded messages and counts them ("2 of 5"). Enter or **Next match** moves down, Shift+Enter or **Previous match** moves up. **Search earlier messages** loads more.

## Keyboard shortcuts

Single keys work when no field, dialog or menu has focus (Escape leaves the composer). **?** lists the ones available on the current page, and a button's tooltip shows its shortcut.

| Key | Action |
|---|---|
| **L** | Collapse or expand the left sidebar |
| **R** | Hide or show the side panel on the right |
| **R** then **1**, **2**… | Open the side panel on its first, second… tab |
| **B** | Browse public chats |
| **C** | Create a chat |
| **P** | Create a project |
| **S** | Workspace settings (for members who can open them) |
| **Esc** | Back to Workspace settings from one of its pages |
| **I** | Profile |
| **/** | Search the workspace |
| **F** | Find in this chat |
| **?** | List the keyboard shortcuts |

## Unread state

A chat with messages you have not seen shows an **Unread messages** icon in the sidebar. In a runtime chat, the icon tells where the agent is:

| Icon | Agent |
|---|---|
| hourglass | **working** on a turn |
| question mark | **waiting** for an answer or a tool approval |
| cross | stopped with an **error** |
| check mark | **done** |
| two Zs | runtime **asleep** |

A thread reply makes a channel unread only for those who follow the thread: its root's author and everyone who replied. Opening the channel then opens that thread, with the reply marked. The channel stays unread until you have opened each thread with unread replies.

## Sharing a chat and chat roles

The **Members** tab of the side panel lists a chat's participants. A member with the permissions can **Invite** a workspace member with a role, change a role, or **Remove** someone (private chats only). Anyone but the owner can **Leave chat**.

Spyria ships four chat roles; admins can add custom ones (see [Admin](./admin.md)).

| Permission | Owner | Editor | Prompter | Reader |
|---|:-:|:-:|:-:|:-:|
| Read the chat | yes | yes | yes | yes |
| Post and prompt the agent | yes | yes | yes | |
| Choose the model and stop the agent | yes | yes | | |
| Invite people to the chat | yes | yes | | |
| Change roles and remove people | yes | | | |
| Manage the chat's tools | yes | | | |
| Rename, move and archive the chat, change its visibility | yes | | | |

The server enforces:

- Nobody gives a role with permissions they do not hold.
- The Owner role cannot be assigned. The owner cannot leave, and nobody can change their role or remove them.
- In a public chat everyone reads and posts, so Reader cannot be given there: make the chat private to restrict someone.
- Only workspace members can be invited.

### Prompts from someone other than the owner

When another participant prompts, the agent runs in the owner's runtime but uses the **prompter's own accounts**, so it never exceeds what the prompter could do:

- A tool server **each member signs in to** uses the prompter's sign-in. A prompter who has not connected it sees "*Name* needs to connect *server*" and a **Connect** link.
- A **shared-login** server is available only if both the owner and the prompter may use the tool.
- **GitHub** acts with the prompter's own account, if their GitHub access allows it (see [Dev mode](./dev-mode.md#the-agents-github-tools)).
- Model calls always use the prompter's own key (see [Agents](./agents.md)).

Which calls wait for approval is set in the [tool approvals](./agents.md#tool-approvals) of the member whose account answers for the call: the prompter for servers each member signs in to and for GitHub, the owner for shared-login servers. On shared-login servers, a write call on a guest's prompt waits by default. That member sees a **Tool approval** card with Approve and Deny. An unanswered call expires after 5 minutes.

What a member's tools return is visible to everyone in the chat; a note says so before your first prompt in a shared chat. Every tool call is recorded with its prompter, owner and approval decision in the audit log. Sessions on a member's own machine take prompts from the owner only.

## Forking a runtime chat

**Fork into my session**, in a runtime chat's header, creates a runtime chat owned by you, in the same project. Anyone who can read the chat can fork it. The fork starts with a quote of the conversation so far and links back with "Forked from". Only runtime chats can be forked; for dev chats, see [Dev mode](./dev-mode.md#forking-a-dev-chat).

Long conversations are shortened in the quote: messages over 8,000 characters are cut, and past 60,000 characters the quote keeps the first message and the newest ones, noting how many it left out.

## Starting a runtime from a channel thread

**Start runtime from this message** creates a runtime chat owned by you, seeded with the whole thread as quoted context. The thread's other authors who can read the channel join as Readers. The channel message links to the new chat, which links back with "Started from #channel".

**Copy thread as context** copies the thread instead, to paste into another chat or a tool outside Spyria.

## When a chat owner leaves the workspace

When an admin removes a member, their runtime chats are **frozen** ("This chat is frozen: its owner left the workspace") and take no prompts. An admin can **Transfer** a frozen chat to an active member. Channels never freeze. See [Admin](./admin.md).

## Side panel

Runtime chats have **Changes**, **Files**, **Browser**, **Usage**, **Connected tools** and **Members** tabs; channels only **Members**. The dev tabs are in [Dev mode](./dev-mode.md).

- **Usage** breaks down the chat's model spend per member and per model.
- **Connected tools** lists the servers the agent can use on your prompts, with your sign-in status. A member with **Manage the chat's tools** can switch a server off or on for the chat. An off server shows **Off in this chat**, and a call to it is refused with "*server* is off for this chat". Every server starts on.

### Browser

**Browser** streams your own Chromium for this chat, running next to the chat's runtime (on your own machine for a session there). The agent browses in it for you, you preview the app it runs, and you step in for a sign-in or a captcha.

- It streams no sound, and video plays poorly: **Open in a new tab** opens the page in your own browser.
- Downloads come to your computer, and pages can upload files up to 8 MB from it, unless an admin turned that off.
- It needs the chat's runtime to be running and stops after 10 minutes without use (**Start again**). Using it keeps the runtime awake.
- It is removed with your sign-ins when the runtime stops, or sooner if an admin limits how long sign-ins last.

Each member has their own browser and sign-ins, and only they watch it. In a chat on its owner's machine, only the owner has one. The agent acts only in the browser of the member who prompted it (see [Agents](./agents.md#browsing)), and what it reads can end up in the chat. It asks before submitting a form or running a script, unless an admin turned that off.

The browser shares only the runtime's network: `localhost` reaches the app the agent runs, but the agent's shell cannot read your browser's cookies or profile. Your workspace may block some networks and sites, and may log the addresses you visit, never page contents. See [Admin](./admin.md#browser).

Files of the project the agent opens with `open_page`, such as an HTML report, are listed for everyone under **Files the agent opened** in the tab's header.
