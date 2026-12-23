# 0056. A tool is always allowed from its approval card, and each kind of tool has one approval choice

Amends [decision 0031](0031-tool-access-levels-and-approvals.md) (members choose their approvals).

## Context

Under decision 0031, a member who did not want a tool to keep asking had to leave the approval card, open **Approvals** in the server's **⋯** menu in their profile, and change that tool there. Each card was a separate click, and each kind of tool had its own kind of control: a choice for write tools, and **Set all to** buttons for read and destructive tools.

## Decision

- **The approval card offers Always allow, Allow this time and Deny.** **Always allow** runs the call and saves that tool as running without asking, for the member whose approval choices apply to the call (the prompter on servers each member signs in to and on GitHub, the chat owner on shared-login servers). This is the member who answers the card. The server saves the choice when it gets the answer, not the page. Approvals that are not a member's tool choice, such as a browser form submission, offer only **Allow this time** and **Deny**.
- **One choice per kind of tool.** The **Read**, **Write** and **Destructive** tabs of **Approvals** each have the same control: **Always allow** (formerly Never), **Ask each time** (formerly Always), and **Custom**, shown only when one tool of the tab is set otherwise. Choosing for a tab sets each of its tools. **Ask on a guest's prompt** stays a choice for single tools on shared-login servers.
- No admin rule overrides a member's approvals. Access per role ([decision 0036](0036-tool-access-per-role-only.md)) still decides which tools a member may call.

## Consequences

- A tool stops asking after one click on its card, and the member can make it ask again in **Approvals**.
- An owner who chooses **Always allow** on a guest's call on a shared-login server lets the next guest calls of that tool run without asking.
- The stored values (`never`, `always`, `guest`) and the server default for write tools are unchanged. The write tab no longer changes that default, so a write tool a server adds later starts on the server's default, as read and destructive tools do.
