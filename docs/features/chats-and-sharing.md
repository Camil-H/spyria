# Chats and sharing

Channels are for members; an AI chat pairs members with an agent in its owner's runtime ([Agents](./agents.md)). Public chats are open to every member, private ones to their participants.

## Prompts from someone other than the owner

The agent runs in the owner's runtime, but each prompt uses the **prompter's own key and accounts**, so it never does more than the prompter could:

- Model calls use the prompter's key.
- A tool server each member signs in to uses the prompter's sign-in; without it, the prompter gets a **Connect** link.
- A shared-login server is available only if both the owner and the prompter may use it; its write calls on a guest's prompt wait for the owner's approval by default.
- GitHub acts with the prompter's account, within their GitHub access.

What a tool returns is visible to everyone in the chat. Every call is recorded with its prompter, owner and approval. Sessions on a member's own machine take prompts from the owner only.

## Starting a runtime from a channel thread

**Start runtime from this message** turns a channel discussion into an AI chat you own, seeded with the whole thread as context. The thread's other authors join as Readers, and the two chats link to each other. **Copy thread as context** copies the thread instead, to paste elsewhere.
