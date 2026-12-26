# 0060. Direct messages are channels with a third visibility, out of every agent's reach

## Context

Members wanted to talk one to one from where they meet: a message in a chat. A private channel with two participants almost does it, but anyone with `members.invite` can add a third person, the owner can make it public, and an agent prompted by either member can post in it or start an AI chat from one of its messages.

## Decision

- **A direct message is a channel whose visibility is `direct`**, next to `public` and `private`. Access is the private channel's: only participants reach it, through their role. The creator is its Owner and the other member a Prompter, but these roles stay on the server: a direct message has no side panel, so no Members tab shows them.
- **One direct message per pair of members.** Its id is built from the two member ids in sorted order, so opening it from either side, again, returns the same chat and adds back a member who left. Nobody has a direct message with themselves, nor with someone who is not an active member. Ids starting with `dm-` are kept for direct messages: no other chat is created or started under one (`reserved_chat_id`), and a chat found under a pair's id is opened only when it is a direct message owned by one of the two (`not_their_direct_chat`).
- **It stays between its two members.** The server refuses an invite, a removal, a role change, a change of visibility and a transfer in a direct message (`direct_chat_stays_between_two`). It is never archived, since its id cannot be used again: archiving it is refused (`direct_chat_not_archivable`).
- **Agents never reach it.** `post_message` answers as if the chat did not exist, the public chat tools see only public chats, and no AI chat starts from one of its messages (`agents_never_in_direct_chats`).
- **It is named after the other member** for each viewer, read from its id so the name stays once that member has left it or the workspace. An external guest sees other members only while they share a chat, so once the other member has left a guest's direct message, the guest sees its stored name, Direct message.
- **It opens from a profile:** a member's avatar and name on a message open a small profile with a **DM** button. An external guest opens one with any member whose message they can see, as they can already talk to them in that chat: the server lets a guest open a direct message only with someone they share a chat with, and answers that anyone else is not a member, as a guest sees no one else.
- **Direct messages gather under DM in the sidebar**, a fixed group shown once a member has one, with no actions: it is not a project, so it is neither renamed nor archived and offers no **New chat**. A direct message is never filed in a project: the server refuses it (`direct_chat_outside_projects`), and the sidebar lets a direct message be dropped only among direct messages. Its row offers only **Leave direct message**, so the member who opened it, who cannot leave it, has no actions menu on it.
- **An outsider learns nothing of a direct message.** Its id can be worked out from the two member ids, so every refusal that depends on a chat being a direct message comes after the check that the caller takes part in it: someone outside, an admin included, gets the answer of a chat that does not exist when they move, archive or transfer it.

## Consequences

- No migration: `visibility` is a text column, and every check that treats a chat as public compares with `public`.
- A new agent path that accepts a channel must refuse a direct message as well; `isDirectChat` in the kernel is the test.
- When a member is removed from the workspace, the other member of each of their direct messages keeps it and its history, whichever of the two opened it: a channel is not frozen when its owner leaves, and the remaining member still reads and posts in it. It is never transferred.
