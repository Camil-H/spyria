# 0060. Direct messages are channels with a third visibility, out of every agent's reach

## Context

Members wanted to talk one to one from where they meet: a message in a chat. A private channel with two participants almost does it, but anyone with `members.invite` can add a third person, the owner can make it public, and an agent prompted by either member can post in it or start an AI chat from one of its messages.

## Decision

- **A direct message is a channel whose visibility is `direct`**, next to `public` and `private`. Access is the private channel's: only participants reach it, through their role. The creator is its Owner and the other member a Prompter, but these roles stay on the server: a direct message has no side panel, so no Members tab shows them.
- **One direct message per pair of members.** Its id is built from the two member ids in sorted order, so opening it from either side, again, returns the same chat and adds back a member who left. Nobody has a direct message with themselves, nor with someone who is not an active member. Ids starting with `dm-` are kept for direct messages: no other chat is created or started under one (`reserved_chat_id`), and a chat found under a pair's id is opened only when it is a direct message owned by one of the two (`not_their_direct_chat`).
- **It stays between its two members.** The server refuses an invite, a removal, a role change, a change of visibility and a transfer in a direct message (`direct_chat_stays_between_two`). It is never archived, since its id cannot be used again: archiving it is refused (`direct_chat_not_archivable`), and archiving its project only takes it out of the project.
- **Agents never reach it.** `post_message` answers as if the chat did not exist, the public chat tools see only public chats, and no AI chat starts from one of its messages (`agents_never_in_direct_chats`).
- **It is named after the other member** for each viewer, read from its id so the name stays once that member has left it or the workspace. An external guest sees other members only while they share a chat, so once the other member has left a guest's direct message, the guest sees its stored name, Direct message.
- **It opens from a profile:** a member's avatar and name on a message open a small profile with a **DM** button.

## Consequences

- No migration: `visibility` is a text column, and every check that treats a chat as public compares with `public`.
- A new agent path that accepts a channel must refuse a direct message as well; `isDirectChat` in the kernel is the test.
- A member removed from the workspace leaves the direct messages they did not open; one they opened keeps its history with the other member, and is never transferred.
