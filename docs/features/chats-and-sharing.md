# Chats and sharing

There are two types of chats: channels and AI chats. A channel is where members talk with each other. An AI chat is where members work with an agent, which runs in the chat owner's runtime ([Agents](./agents.md)).

## Direct messages

Click a member's avatar or name on a message to open their profile, then **DM** to talk with them alone. A DM is a private channel between the two of you, named after the other person, and opening it again from either side returns to the same one. Your DMs gather under **DM** in the sidebar, which shows once you have one: it cannot be renamed or removed, has no **New chat**, and a DM cannot be moved into a project. An external guest can open a DM with any member they share a chat with, so with anyone whose message they can see. When either of you is removed from the workspace, the other keeps the DM and its history. It has no side panel: no members list, and no roles to show or change. Nobody else can be added, it cannot be made public, and agents can never reach it: they cannot read it, search it or post in it, and no AI chat starts from its messages ([decision 0060](../decisions/0060-direct-messages.md)).

## External guests

An Admin invites someone outside the organization with the **External guest** role. They reach only the chats someone adds them to, and see only the people in those chats: public chats and channels stay closed to them, and they can be removed from a public chat like from a private one. Like everyone, they file chats in their own projects. They use only the GitHub repositories granted to the External guest role in **GitHub**. Their agent has the same tools as a member's, and reaches only what they reach. To make an external guest a member, or a member an external guest, remove them and invite them again.

The invite sets when their access ends: after 30 days, 90 days or a year, or never. **Members and roles** shows when it ends, and **Change when access ends** in the guest's row sets a new end from today. A workspace that enforces its own single sign-on admits external guests once it has claimed its domain: they sign in with their own Google, Microsoft or other account, and sign in again every 12 hours. On a hosted Spyria that sells plans, an external guest takes a seat of the Team plan like a member, and the free plan admits none: a guest is refused while the workspace is on it ([decision 0053](../decisions/0053-plans-and-billing.md)).

## Prompts from someone other than the owner

The agent runs in the owner's runtime, but each prompt uses the **prompter's own key and accounts**, so it never does more than the prompter could:

- Model calls use the prompter's key.
- A tool server each member signs in to uses the prompter's sign-in; without it, the prompter gets a **Connect** link.
- GitHub acts with the prompter's account, within their GitHub access.

What a tool returns is visible to everyone in the chat. Every call is recorded with its prompter, owner and approval. Sessions on a member's own machine take prompts from the owner only.

## Files

A message carries up to six files of any type, 100 MB each. Images, sound, video and PDFs show in the chat; any other file is offered as a download. In an AI chat, the next prompt saves each file in the runtime's workspace, in `uploads/`, for the agent to open; in a chat on a GitHub repository, the files saved there stay out of commits while still showing in the Files tab.

The **Files** tab shows the runtime's workspace. Images, video, sound and PDFs show as they are, text and code highlighted. While the runtime runs:

- **Download** a file, a folder as a zip, or the whole workspace with **Download all**, up to 2 GB.
- To finish a file elsewhere (Photoshop, Figma), open it, then choose **Send a new version**, or drop the new file on it. The file joins your message as a new version of its path; once sent, it replaces the file in the runtime and the agent is told. The earlier version stays downloadable from the chat.

## Starting an AI chat from a channel thread

**Start AI chat from this message** turns a channel discussion into an AI chat you own, seeded with the whole thread as context. Its images and files come along: they show on the AI chat's first message, and the first prompt saves them in the runtime for the agent to open. A fork carries those of its source chat the same way. The thread's other authors join as Readers, and the two chats link to each other.

## How long history is kept

Each workspace keeps its messages for a period ([decision 0054](../decisions/0054-history-retention.md)): 90 days on the free plan, without limit on Team. On Enterprise, and on an instance that does not sell plans, an Admin chooses 30 or 90 days, 1, 2, 5 or 7 years, or no limit, in **Workspace settings › History**.

- A message older than the period is hidden: it leaves every member's chats and search, and no agent reads it through a tool, a fork or a thread. A chat that began before the period shows "Messages older than 90 days are hidden" above its oldest message, with the workspace's period, and a reply whose original is hidden says "The original message is older than 90 days".
- Seven days later the message is deleted, with its edits and attachments. Upgrading, or choosing a longer period, within those 7 days shows it again. Chats stay, with their names and members, and the audit log keeps its own records.
- A pull request card counts from its last change, not from when the pull request was opened: a pull request still being pushed to or reviewed keeps its card, however old.
- Nothing is deleted while the workspace is suspended.
