# Machines

Agents run either on the workspace's runtime hosts (Pi) or on a member's own machine (Claude Code and Codex). What the agent does is in [Agents](./agents.md).

## Runtime hosts and runtimes

- A **runtime** is a sandboxed container, one per AI chat. Its files survive sleep (after an hour idle) and restarts; it is removed 7 days after it stops.
- A **runtime host** is a machine with Docker that runs Spyria's host program. It connects out to Spyria, so it needs no open port.

| | Workspace runtime host | A member's machine |
|---|---|---|
| Added by | an admin, in **Workspace settings > Runtimes** | the member, in **Profile > My machine** |
| Runs | Pi, for any member's AI chats | Claude Code and Codex, for its owner only |
| Model calls | the prompter's key, through Spyria's gateway | the owner's subscription |

## Versions and updates

- **Update needed**: the host is too old and takes no work until it is updated; a host from before the **Update host** button is refused.
- **Update available**: the host still works, but a newer version exists.

Both badges open **Update host**: the host replaces itself with the version of Spyria and keeps its sign-ins, token and runtimes. Admins update workspace hosts; members update their own machine. If the update does not finish, the host keeps running its old version; the reason is in `docker logs spyria-host-update` on that machine.

Hosts from before this button, and the host started by an install's Compose file (updated with the install), show the update command to run on that machine instead. Runtimes switch to the new version at their next start and keep their files.

## Removing a host

**Remove** disconnects a host or a member's machine for good; its runtimes stop. Tick **Also delete its runtimes and the files in them** to delete them from the machine too ([Operations](../guides/operations.md#removing-a-runtime-host)).

## Isolation and egress

- Runtimes cannot reach each other where Docker isolates networks (Docker Engine on Linux, not every desktop Docker).
- A runtime never holds a member's key or GitHub token.
- Outbound traffic is not filtered. On a cloud VM you set up yourself, block the metadata endpoint (`169.254.169.254`) and private ranges in the provider's firewall; the cloud modules do it for you.

## Behind an outbound proxy

Set `HTTPS_PROXY` (or `HTTP_PROXY`) and `NO_PROXY` before running the host command. Only the host's connection to Spyria uses the proxy ([Operations](../guides/operations.md#behind-an-outbound-proxy)).

## A member's own machine

Claude Code and Codex use your own subscription, on your computer; the sign-in never leaves it. **Never set it up on a machine others use**: the agent runs as you.

1. In **Profile > My machine**, click **Set up** on the Claude Code or Codex row and run the command.
2. Sign in once with the `login` command Spyria shows, then open the URL it prints.
3. In a new AI chat, set **Runs on** to **Local · Claude Code** or **Local · Codex**.

Only you prompt; others read. Model calls are not metered or budgeted, while the workspace's tools still go through Spyria with your access.

Admins can turn this off in **Workspace settings > Runtimes > Member local runtimes** (on by default). When off, members cannot add a machine or start such a session, and existing ones refuse prompts.
